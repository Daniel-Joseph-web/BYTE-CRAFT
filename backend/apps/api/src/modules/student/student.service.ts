import bcrypt from 'bcryptjs';
import { Prisma } from '@bytecraft/db';
import { prisma } from '../../lib/prisma';
import { Errors } from '../../lib/errors';
import { mediaUrl, mediaView } from '../../lib/media';
import { getGroup } from '../../lib/settings';
import {
  attemptClosureReason,
  attemptDeadline,
  effectiveAttemptDeadline,
  sittingCloseForAttempt,
  isActiveAttemptStatus,
  isCompletedAttemptStatus,
  isSittingClosed,
  isSittingPastClose,
  resolveAttemptAccess,
  resolveRetakePolicy,
  resolveInfractionPolicy,
} from '../../lib/exam-policy';
import { readSelectedPositions, scoreAttempt, handleClosedAttemptError } from '../public-exams/scoring';
import { recordTabSwitchViolation, recordAttemptClientEvent } from '../public-exams/attempt-security';
import { buildAttemptScriptPayload } from '../admin/results.controller';

import { publishRealtimeEvent } from '../../lib/realtime';
import { notifyUsers } from '../../lib/notify';
import {
  checkAccessCodeRateLimit,
  clearFailedAccessCode,
  recordFailedAccessCode,
} from '../../lib/rate-limiter';

interface SittingPaperCacheItem {
  candidateQuestions: Array<{
    sectionId: string;
    questionVersionId: string;
    weightedMarks: number;
    options: { position: number }[];
  }>;
  totalMarks: number;
  cachedAt: number;
}
const sittingPaperCache = new Map<string, SittingPaperCacheItem>();
const lastHeartbeatEventDbWrite = new Map<string, number>();

/**
 * Automatically synchronizes sitting statuses:
 * 1. Transitions SCHEDULED sittings to OPEN when startsAt has arrived and now <= endsAt.
 * 2. Transitions OPEN sittings to CLOSED when endsAt has passed and auto-submits lingering attempts.
 * 3. Broadcasts realtime events and dispatches notifications so users see status switch instantly.
 */
export async function syncSittingStatuses() {
  const now = new Date();
  try {
    // Open scheduled sittings only after re-reading the locked window. A blank
    // close remains open-ended; an exam-wide public close still caps it.
    const toOpen = await prisma.sitting.findMany({
      where: { status: 'SCHEDULED', startsAt: { lte: now } },
      include: {
        exam: {
          select: {
            title: true,
            course: { select: { code: true } },
            subject: { select: { name: true } },
          },
        },
        students: { select: { studentId: true } },
      },
    });

    for (const candidate of toOpen) {
      const opened = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sittings WHERE id = ${candidate.id} FOR UPDATE`;
        const current = await tx.sitting.findUnique({
          where: { id: candidate.id },
          select: {
            status: true,
            startsAt: true,
            endsAt: true,
            isPublic: true,
            exam: { select: { publicClosesAt: true, audience: true, settings: true } },
          },
        });
        if (!current || current.status !== 'SCHEDULED' || current.startsAt > now) return false;
        if (isSittingPastClose(sittingCloseForAttempt(current), now)) return false;
        await tx.sitting.update({ where: { id: candidate.id }, data: { status: 'OPEN' } });
        return true;
      });
      if (!opened) continue;

      const label = candidate.exam.course
        ? candidate.exam.course.code
        : (candidate.exam.subject?.name ?? candidate.exam.title);
      if (candidate.students.length > 0) {
        await prisma.$transaction(async (tx) => {
          await notifyUsers(
            tx,
            candidate.students.map((s) => s.studentId),
            {
              type: 'EXAM_REMINDER',
              title: `Exam is Now Live: ${label}`,
              body: `${label} — "${candidate.exam.title}" has started. Proceed to your workstation.`,
              meta: { kind: 'EXAM_LIVE', sittingId: candidate.id, href: '/student' },
            },
          );
        }).catch(() => {});
      }

      void publishRealtimeEvent({
        event: 'sitting.status',
        target: { roles: ['ADMIN', 'STUDENT'] },
        data: {
          sittingId: candidate.id,
          status: 'OPEN',
          examTitle: candidate.exam.title,
          label,
        },
      });
    }

    // Close each expired sitting and score its active attempts atomically. If
    // scoring fails, the transaction rolls back so the next sync can retry.
    const expired = await prisma.sitting.findMany({
      where: {
        status: { in: ['SCHEDULED', 'OPEN'] },
        OR: [
          { endsAt: { lte: now } },
          { isPublic: true, exam: { publicClosesAt: { lte: now } } },
          { exam: { audience: 'PUBLIC', publicClosesAt: { lte: now } } },
        ],
      },
      select: { id: true },
    });

    for (const candidate of expired) {
      let closed = false;
      try {
        closed = await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM sittings WHERE id = ${candidate.id} FOR UPDATE`;
          const current = await tx.sitting.findUnique({
            where: { id: candidate.id },
            select: {
              status: true,
              endsAt: true,
              isPublic: true,
              exam: { select: { publicClosesAt: true, audience: true, settings: true } },
            },
          });
          if (!current || (current.status !== 'SCHEDULED' && current.status !== 'OPEN')) return false;
          const close = sittingCloseForAttempt(current);
          if (!close || !isSittingPastClose(close, new Date())) return false;

          const lingering = await tx.attempt.findMany({
            where: { sittingId: candidate.id, status: { in: ['IN_PROGRESS', 'PAUSED'] } },
            select: { id: true },
          });
          for (const attempt of lingering) {
            try {
              await scoreAttempt(tx, attempt.id, { auto: true, endedReason: 'EXPIRED' });
            } catch (error) {
              // A concurrent submit may already have committed the result. Any
              // other failure must roll back the close and be retried.
              await handleClosedAttemptError(error, tx, attempt.id);
            }
          }
          await tx.sitting.update({ where: { id: candidate.id }, data: { status: 'CLOSED' } });
          return true;
        }, { timeout: 30000, maxWait: 10000 });
      } catch (error: any) {
        console.warn(`[Sync Sittings] Could not close ${candidate.id}:`, error?.message);
        continue;
      }

      if (closed) {
        void publishRealtimeEvent({
          event: 'sitting.status',
          target: { roles: ['ADMIN', 'STUDENT'] },
          data: { sittingId: candidate.id, status: 'CLOSED' },
        });
      }
    }
  } catch (err: any) {
    console.warn('[Sync Sittings] Warning:', err?.message);
  }
}

// Alias for existing callers
export const closeExpiredSittings = syncSittingStatuses;

function assertAttemptAccessAllowed(
  access: ReturnType<typeof resolveAttemptAccess>,
  retakePolicy: { maxAttempts: number },
) {
  if (access.allowed) return;
  if (access.reason === 'FOCUS_LOSS_RETAKE_REQUIRED') {
    throw Errors.conflict(
      'FOCUS_LOSS_RETAKE_REQUIRED',
      'The focus-loss limit was reached. Contact the administrator for a retake.',
    );
  }
  if (access.reason === 'MAX_ATTEMPTS') {
    throw Errors.conflict('MAX_ATTEMPTS', `This examination allows ${retakePolicy.maxAttempts} attempt(s).`);
  }
  throw Errors.conflict('EXAM_ALREADY_TAKEN', 'Your examination has already been taken and submitted. Contact the administrator if you need a retake.');
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function gradeToPoint(grade: string): number {
  switch (grade.toUpperCase()) {
    case 'A': return 5.0;
    case 'B': return 4.0;
    case 'C': return 3.0;
    case 'D': return 2.0;
    case 'E': return 1.0;
    default: return 0.0;
  }
}

export async function getStudentProfile(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, names: true, email: true },
  });

  if (!user) throw Errors.notFound('Student');

  const namesParts = user.names.trim().split(/\s+/);
  const firstName = namesParts[0] || 'Student';

  // Students are plain users: email + password, no matric/level/department.
  return {
    id: user.id,
    names: user.names,
    firstName,
    email: user.email,
  };
}

export async function getStudentDashboard(userId: string) {
  await closeExpiredSittings();
  const student = await getStudentProfile(userId);
  const [generalSettings, examSettings] = await Promise.all([
    getGroup('general'),
    getGroup('exam'),
  ]);
  const liveExamMode = generalSettings.liveExamMode ?? true;
  const immediateResultDisplay = examSettings.immediateResultDisplay ?? false;

  // Active course enrollments for this student
  const enrollments = await prisma.enrollment.findMany({
    where: { studentId: userId, status: 'ACTIVE' },
    select: { courseId: true },
  });
  const courseIds = enrollments.map((e) => e.courseId);

  // Sittings for student (registered in sitting OR enrolled in course)
  // Only APPROVED exams that have not been cancelled
  const sittings = await prisma.sitting.findMany({
    where: {
      status: { not: 'CANCELLED' },
      isPublic: false,
      exam: {
        status: { in: ['APPROVED', 'LOCKED'] },
      },
      OR: [
        { students: { some: { studentId: userId } } },
        ...(courseIds.length ? [{ exam: { courseId: { in: courseIds } } }] : []),
        { exam: { audience: 'INSTITUTIONAL' as const } },
      ],
    },
    include: {
      exam: {
        include: {
          course: true,
          session: true,
        },
      },
      venueRef: true,
      students: {
        where: { studentId: userId },
      },
      attempts: {
        where: { studentId: userId, status: { not: 'NOT_STARTED' } },
        include: {
          results: { where: { isCurrent: true } },
        },
        orderBy: { attemptNo: 'desc' },
        take: 1,
      },
    },
    orderBy: { startsAt: 'asc' },
  });

  const now = new Date();
  const live: any[] = [];
  const upcoming: any[] = [];
  const completed: any[] = [];

  for (const s of sittings) {
    const exam = s.exam;
    // If the exam is no longer approved or locked, skip it
    if (exam.status !== 'APPROVED' && exam.status !== 'LOCKED') continue;

    // Strict enrolled course filtering:
    // A student who didn't take or was not assigned to a course can NEVER see or write the exam.
    // e.g. Accounting students only see accounting exams, never computer science exams.
    if (exam.courseId) {
      const isEnrolled = courseIds.includes(exam.courseId);
      const isExplicitlySeated = s.students.length > 0;
      if (!isEnrolled && !isExplicitlySeated) {
        continue;
      }
    }

    const courseCode = exam.course?.code || exam.title;
    const courseTitle = exam.course?.title || exam.title;
    const unit = exam.course?.units || 3;
    const venueLabel = s.venueRef?.name || s.venue || 'Byte Craft CBT Centre';
    const seat = s.students[0]?.seatLabel || 'Seat Assigned';
    const latestAttempt = s.attempts[0];
    const effectiveClose = sittingCloseForAttempt(s);

    const completedAttempt = latestAttempt && isCompletedAttemptStatus(latestAttempt.status);
    const inProgress = latestAttempt && isActiveAttemptStatus(latestAttempt.status);
    const retakePolicy = resolveRetakePolicy(exam.settings);
    const focusPolicy = resolveInfractionPolicy(exam.settings, examSettings);
    const attemptCount = completedAttempt
      ? await prisma.attempt.count({
          where: { sittingId: s.id, studentId: userId, status: { not: 'NOT_STARTED' } },
        })
      : 0;
    const access = completedAttempt
      ? resolveAttemptAccess(latestAttempt, retakePolicy, focusPolicy, attemptCount)
      : null;
    const isSubmitted = Boolean(
      completedAttempt &&
        (isSittingClosed(s.status) || !access?.allowed || isSittingPastClose(effectiveClose, now)),
    );

    // Format times with Africa/Lagos timezone (WAT, UTC+1) so students see exact scheduled exam time
    const startStr = s.startsAt.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Africa/Lagos' });
    const endStr = effectiveClose
      ? effectiveClose.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Africa/Lagos' })
      : 'No closing time';
    const dateLabel = s.startsAt.toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });

    if (isSubmitted) {
      const res = latestAttempt.results[0];
      const isResultReleased = res?.status === 'RELEASED';
      const canShowScore = immediateResultDisplay || isResultReleased;

      const percent = res ? Number(res.percent) : 0;
      const rawScore = res ? Number(res.rawScore) : null;
      const maxScore = res ? Number(res.maxScore) : null;
      const grade = res ? res.grade : 'P';
      completed.push({
        id: s.id,
        examId: exam.id,
        code: courseCode,
        title: courseTitle,
        status: 'completed',
        dateLabel,
        venue: venueLabel,
        unit,
        score: canShowScore
          ? (res && rawScore != null && maxScore != null
              ? `${rawScore} / ${maxScore} (${Math.round(percent)}%)`
              : (res ? `${Math.round(percent)}%` : 'Pending'))
          : 'Awaiting Administrative Release',
        rawScore: canShowScore ? rawScore : null,
        maxScore: canShowScore ? maxScore : null,
        percent: canShowScore && res ? Math.round(percent) : null,
        grade: canShowScore ? grade : '—',
        resultStatus: res?.status ?? null,
        attemptId: latestAttempt.id,
      });
      continue;
    }

    // If global exam window has ended, auto-close sitting and it is no longer live
    if (isSittingPastClose(effectiveClose, now)) {
      if (s.status === 'OPEN') {
        prisma.sitting.update({ where: { id: s.id }, data: { status: 'CLOSED' } }).catch(() => {});
      }
      continue;
    }

    // If live exam mode is turned off platform-wide in Admin Settings, live exams are suspended
    if (!liveExamMode) {
      if (s.status === 'SCHEDULED' || now < s.startsAt) {
        upcoming.push({
          id: s.id,
          examId: exam.id,
          code: courseCode,
          title: courseTitle,
          status: 'upcoming',
          dateLabel,
          windowLabel: `${startStr} to ${endStr}`,
          durationLabel: `${s.durationMin} min`,
          venue: venueLabel,
          unit,
        });
      }
      continue;
    }

    const graceMins = s.lateGraceMin || 15;
    const isGraceExpired = !inProgress && !access?.adminRetake && now > new Date(s.startsAt.getTime() + graceMins * 60_000);

    const isTimeLive = now >= s.startsAt && !isSittingPastClose(effectiveClose, now);
    // An exam sitting is live if it is explicitly OPEN or its scheduled window is active (and not CLOSED)
    const isLiveWindow =
      (s.status === 'OPEN' && !isSittingPastClose(effectiveClose, now)) ||
      (s.status === 'SCHEDULED' && isTimeLive) ||
      (inProgress && !isSittingPastClose(effectiveClose, now) && s.status !== 'CLOSED');

    const notifications = await prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 15,
    });

    const isPublicExam = s.isPublic || exam.audience === 'PUBLIC';
    let accessCode: string | null = null;

    if (!isPublicExam) {
      const codeNotif = notifications.find(
        (n) => n.meta && typeof n.meta === 'object' && (n.meta as any).sittingId === s.id && (n.meta as any).accessCode
      );
      accessCode = codeNotif ? (codeNotif.meta as any).accessCode : null;
      if (!accessCode && s.accessCodeHash) {
        const userNotif = await prisma.notification.findFirst({
          where: {
            userId,
            type: 'EXAM_REMINDER',
            meta: { path: ['sittingId'], equals: s.id },
          },
          select: { meta: true },
        });
        if (userNotif?.meta && typeof userNotif.meta === 'object' && (userNotif.meta as any).accessCode) {
          accessCode = (userNotif.meta as any).accessCode;
        }
      }
      if (!accessCode && exam.settings && typeof exam.settings === 'object') {
        const setCode = (exam.settings as Record<string, any>).accessCode;
        if (typeof setCode === 'string' && setCode.trim()) {
          accessCode = setCode.trim();
        }
      }
    }

    if (isLiveWindow) {
      live.push({
        id: s.id,
        examId: exam.id,
        code: courseCode,
        title: courseTitle,
        status: 'live',
        dateLabel,
        windowLabel: `${startStr} to ${endStr}`,
        durationLabel: `${s.durationMin} min`,
        durationMin: s.durationMin,
        venue: venueLabel,
        seat,
        unit,
        lateText: isGraceExpired ? 'Entry grace period has expired — entry blocked' : 'Session is active — proceed to exam hall',
        isGraceExpired,
        requiresAccessCode: Boolean(s.accessCodeHash),
        accessCode,
        attemptId: latestAttempt?.id || null,
        attemptStatus: latestAttempt?.status || 'NOT_STARTED',
        retakeGranted: access?.adminRetake ?? false,
        previousAttemptStatus: completedAttempt ? latestAttempt.status : null,
      });
    } else if (s.status === 'SCHEDULED' || now < s.startsAt) {
      upcoming.push({
        id: s.id,
        examId: exam.id,
        code: courseCode,
        title: courseTitle,
        status: 'upcoming',
        dateLabel,
        windowLabel: `${startStr} to ${endStr}`,
        durationLabel: `${s.durationMin} min`,
        durationMin: s.durationMin,
        venue: venueLabel,
        unit,
        requiresAccessCode: Boolean(s.accessCodeHash),
        accessCode,
      });
    }
  }

  const notifications = await prisma.notification.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 15,
  });

  return { student, live, upcoming, completed, notifications };
}

export async function getSittingDetails(userId: string, sittingId: string) {
  await closeExpiredSittings();
  const sitting = await prisma.sitting.findUnique({
    where: { id: sittingId },
    include: {
      exam: {
        include: {
          course: {
            include: {
              module: {
                include: {
                  track: true,
                },
              },
            },
          },
          session: true,
          sections: {
            include: {
              _count: { select: { questions: true } },
            },
          },
        },
      },
      venueRef: true,
      students: { where: { studentId: userId } },
      attempts: {
        where: { studentId: userId, status: { not: 'NOT_STARTED' } },
        include: {
          results: { where: { isCurrent: true } },
        },
        orderBy: { attemptNo: 'desc' },
        take: 1,
      },
    },
  });

  if (!sitting) throw Errors.notFound('Sitting');

  // Strict course assignment check: A student who didn't take the course can NEVER write the exam.
  if (sitting.exam.courseId) {
    const isExplicitlySeated = sitting.students.length > 0;
    if (!isExplicitlySeated) {
      const [enrollment, courseAssign] = await Promise.all([
        prisma.enrollment.findFirst({
          where: { studentId: userId, courseId: sitting.exam.courseId, status: 'ACTIVE' },
        }),
        prisma.courseAssignment.findFirst({
          where: { userId, courseId: sitting.exam.courseId },
        }),
      ]);
      if (!enrollment && !courseAssign) {
        throw Errors.forbidden(
          'COURSE_NOT_ASSIGNED',
          'You are not enrolled in or assigned to this course and are not permitted to write this examination.',
        );
      }
    }
  }
  if (sitting.status === 'CANCELLED') {
    throw Errors.conflict('SITTING_CANCELLED', 'This examination sitting has been cancelled.');
  }
  if (sitting.status === 'CLOSED') {
    throw Errors.conflict('SITTING_CLOSED', 'This examination sitting has ended and is closed.');
  }
  if (sitting.exam.status !== 'APPROVED' && sitting.exam.status !== 'LOCKED') {
    throw Errors.conflict('EXAM_NOT_ACTIVE', 'This examination is currently disabled or not published.');
  }

  // Strict course assignment check: A student who didn't take the course can NEVER access or write the exam.
  if (sitting.exam.courseId) {
    const isExplicitlySeated = sitting.students.length > 0;
    if (!isExplicitlySeated) {
      const [enrollment, courseAssign] = await Promise.all([
        prisma.enrollment.findFirst({
          where: { studentId: userId, courseId: sitting.exam.courseId, status: 'ACTIVE' },
        }),
        prisma.courseAssignment.findFirst({
          where: { userId, courseId: sitting.exam.courseId },
        }),
      ]);
      if (!enrollment && !courseAssign) {
        throw Errors.forbidden(
          'COURSE_NOT_ASSIGNED',
          'You are not enrolled in or assigned to this course and are not permitted to write this examination.',
        );
      }
    }
  }

  const [examSettings, generalSettings] = await Promise.all([
    getGroup('exam'),
    getGroup('general'),
  ]);

  if (generalSettings.liveExamMode === false) {
    throw Errors.conflict('EXAMS_DISABLED', 'Examinations are temporarily suspended by administrator.');
  }
  const now = new Date();
  const student = await getStudentProfile(userId);
  const exam = sitting.exam;
  const course = exam.course;
  const session = exam.session;

  const totalQuestions = exam.sections.reduce((acc, s) => acc + s._count.questions, 0);
  const latestAttempt = sitting.attempts[0];
  const effectiveClose = sittingCloseForAttempt(sitting);

  const inProgress = latestAttempt && isActiveAttemptStatus(latestAttempt.status);
  const completedAttempt = latestAttempt && isCompletedAttemptStatus(latestAttempt.status);
  const retakePolicy = resolveRetakePolicy(exam.settings);
  const focusPolicy = resolveInfractionPolicy(exam.settings, examSettings);
  const attemptCount = completedAttempt
    ? await prisma.attempt.count({ where: { sittingId, studentId: userId, status: { not: 'NOT_STARTED' } } })
    : 0;
  const access = completedAttempt
    ? resolveAttemptAccess(latestAttempt, retakePolicy, focusPolicy, attemptCount)
    : null;
  const adminRetake = access?.adminRetake ?? false;
  const isAlreadyTaken = Boolean(completedAttempt && !access?.allowed);
  const accessDeniedReason = access && !access.allowed ? access.reason : null;
  const userRecord = await prisma.user.findUnique({
    where: { id: userId },
    select: { createdAt: true },
  });
  const wasCreatedDuringSitting = userRecord && userRecord.createdAt >= new Date(sitting.startsAt.getTime() - 30 * 60_000);
  const graceMins = sitting.lateGraceMin || 15;
  const isGraceExpired = !inProgress && !isAlreadyTaken && !adminRetake && !wasCreatedDuringSitting && now > new Date(sitting.startsAt.getTime() + graceMins * 60_000);
  const isWindowClosed = isSittingPastClose(effectiveClose, now);
  const isNotStartedYet = !inProgress && (now < sitting.startsAt && sitting.status !== 'OPEN');

  return {
    sitting: {
      id: sitting.id,
      examId: exam.id,
      title: exam.title,
      courseCode: course?.code || exam.title,
      courseTitle: course?.title || exam.title,
      courseLevel: course?.level ? `${course.level} Level` : '300 Level',
      moduleName: course?.module?.name || 'Computer Science',
      trackName: course?.module?.track?.name || 'Track of Basic Sciences',
      sessionName: session?.name || '2026/2027 Academic Session',
      durationMin: sitting.durationMin,
      questionCount: totalQuestions || 40,
      venue: sitting.venueRef?.name || sitting.venue || 'CBT Centre 1',
      seatLabel: sitting.students[0]?.seatLabel || null,
      status: isWindowClosed ? 'CLOSED' : sitting.status,
      startsAt: sitting.startsAt,
      endsAt: effectiveClose,
      requiresAccessCode: Boolean(sitting.accessCodeHash),
      accessCode:
        !sitting.isPublic &&
        exam.audience !== 'PUBLIC' &&
        exam.settings &&
        typeof exam.settings === 'object'
          ? (((exam.settings as Record<string, any>).accessCode as string | undefined) ?? null)
          : null,
      instructions: exam.instructions || null,
      antiCheatEnabled: focusPolicy.antiCheatEnabled,
      tabSwitchLimit: focusPolicy.tabSwitchLimit,
      isAlreadyTaken,
      retakeGranted: adminRetake,
      focusLossLocked: access?.focusLossLocked ?? false,
      accessDeniedReason,
      isGraceExpired,
      isWindowClosed,
      isNotStartedYet,
    },
    retakeGranted: adminRetake,
    focusLossLocked: access?.focusLossLocked ?? false,
    accessDeniedReason,
    candidate: {
      id: student.id,
      names: student.names,
      verified: true,
    },
    attempt: latestAttempt
      ? {
          id: latestAttempt.id,
          status: latestAttempt.status,
          startedAt: latestAttempt.startedAt,
          deadlineAt: effectiveAttemptDeadline(
            latestAttempt.deadlineAt,
            sittingCloseForAttempt(sitting),
          ),
          submittedAt: latestAttempt.submittedAt,
          attemptNo: latestAttempt.attemptNo,
          tabSwitchCount: latestAttempt.tabSwitchCount,
          retakeGranted: adminRetake,
        }
      : null,
  };
}

export async function startSittingAttempt(
  userId: string,
  sittingId: string,
  accessCode?: string,
  clientIp?: string,
  sessionId?: string,
) {
  const sitting = await prisma.sitting.findUnique({
    where: { id: sittingId },
    include: {
      exam: {
        include: {
          course: true,
          sections: {
            orderBy: { position: 'asc' },
            include: {
              questions: {
                orderBy: { position: 'asc' },
                include: {
                  version: {
                    include: {
                      stemMedia: true,
                      question: true,
                      options: { orderBy: { position: 'asc' }, include: { media: true } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      students: { where: { studentId: userId } },
      attempts: {
        where: { studentId: userId, status: { not: 'NOT_STARTED' } },
        include: {
          questions: {
            orderBy: { position: 'asc' },
            include: {
              section: true,
              questionVersion: {
                include: {
                  stemMedia: true,
                  question: true,
                  options: { orderBy: { position: 'asc' }, include: { media: true } },
                },
              },
            },
          },
          answers: true,
        },
        orderBy: { attemptNo: 'desc' },
        take: 1,
      },
    },
  });

  if (!sitting) throw Errors.notFound('Sitting');

  // Strict course assignment check: A student who didn't take the course can NEVER write the exam.
  if (sitting.exam.courseId) {
    const isExplicitlySeated = sitting.students.length > 0;
    if (!isExplicitlySeated) {
      const [enrollment, courseAssign] = await Promise.all([
        prisma.enrollment.findFirst({
          where: { studentId: userId, courseId: sitting.exam.courseId, status: 'ACTIVE' },
        }),
        prisma.courseAssignment.findFirst({
          where: { userId, courseId: sitting.exam.courseId },
        }),
      ]);
      if (!enrollment && !courseAssign) {
        throw Errors.forbidden(
          'COURSE_NOT_ASSIGNED',
          'You are not enrolled in or assigned to this course and are not permitted to write this examination.',
        );
      }
    }
  }

  const [generalSettings, examSettings] = await Promise.all([
    getGroup('general'),
    getGroup('exam'),
  ]);
  if (generalSettings.liveExamMode === false) {
    throw Errors.conflict('EXAMS_DISABLED', 'Examinations are temporarily suspended by administrator.');
  }
  if (sitting.exam.status !== 'APPROVED' && sitting.exam.status !== 'LOCKED') {
    throw Errors.conflict('EXAM_NOT_ACTIVE', 'This examination is currently disabled or not published.');
  }

  const now = new Date();

  // Start, resume, grace, and retake decisions are deliberately made again in
  // the locked transaction below. The pre-transaction rows are only used to
  // prepare the paper and validate the candidate/access code.

  // Ensure candidate is registered for this sitting
  if (!sitting.students.length) {
    await prisma.sittingStudent.create({
      data: { sittingId: sitting.id, studentId: userId, seatLabel: 'Seat 42' },
    }).catch(() => {});
  }

  // The start briefing and quiz page can both call this endpoint. An active
  // attempt has already been unlocked, so resuming it must not require the
  // access code again or create a start/redirect loop.
  const resumingActiveAttempt = sitting.attempts.some((attempt) =>
    isActiveAttemptStatus(attempt.status),
  );
  let accessCodeValidated = !sitting.accessCodeHash;

  const validateAccessCode = async () => {
    if (!sitting.accessCodeHash || accessCodeValidated) return;

    await checkAccessCodeRateLimit(userId, sitting.id);

    if (!accessCode) {
      throw Errors.badRequest('ACCESS_CODE_REQUIRED', 'Please enter the access code provided in your student notifications or by your invigilator.');
    }
    const cleanCode = accessCode.trim().toUpperCase();
    const matches =
      (await bcrypt.compare(cleanCode, sitting.accessCodeHash)) ||
      (await bcrypt.compare(accessCode.trim(), sitting.accessCodeHash));

    if (!matches) {
      await recordFailedAccessCode(userId, sitting.id);
      throw Errors.badRequest('INVALID_ACCESS_CODE', 'Invalid access code. Please check your notifications or consult your invigilator.');
    }

    await clearFailedAccessCode(userId, sitting.id);
    accessCodeValidated = true;
  };

  if (!resumingActiveAttempt) {
    await validateAccessCode();
  }

  // The deadline is calculated again inside the locked start transaction below.

  // Gather questions from exam sections (Optimized with high-concurrency blueprint cache)
  type PaperQuestionItem = {
    sectionId: string;
    questionVersionId: string;
    weightedMarks: number;
    options: { position: number }[];
  };

  let candidateQuestions: PaperQuestionItem[] = [];
  let totalMarks = 0;

  const cachedPaper = sittingPaperCache.get(sittingId);
  if (cachedPaper && now.getTime() - cachedPaper.cachedAt < 120_000) {
    candidateQuestions = cachedPaper.candidateQuestions;
    totalMarks = cachedPaper.totalMarks;
  } else {
    for (const section of sitting.exam.sections) {
      for (const q of section.questions) {
        candidateQuestions.push({
          sectionId: section.id,
          questionVersionId: q.questionVersionId,
          weightedMarks: Number(q.version.marks) * Number(section.weight || 1),
          options: q.version.options,
        });
      }
    }

    // Fallback: If no questions were assigned to sections yet, pick approved questions for this course / topic
    if (candidateQuestions.length === 0) {
      let section: any = sitting.exam.sections[0];
      if (!section) {
        section = await prisma.examSection.create({
          data: {
            examId: sitting.examId,
            position: 1,
            title: 'General Section',
            timerMode: 'SHARED',
            weight: new Prisma.Decimal(1),
          },
        });
      }

      const approvedVersions = await prisma.questionVersion.findMany({
        where: {
          status: 'APPROVED',
          ...(sitting.exam.courseId ? { question: { courseId: sitting.exam.courseId } } : {}),
        },
        include: {
          options: { orderBy: { position: 'asc' } },
        },
        take: 40,
      });

      // If still none for the specific course, take any approved questions in the database
      const pool = approvedVersions.length
        ? approvedVersions
        : await prisma.questionVersion.findMany({
            where: { status: 'APPROVED' },
            include: { options: { orderBy: { position: 'asc' } } },
            take: 40,
          });

      for (const version of pool) {
        candidateQuestions.push({
          sectionId: section.id,
          questionVersionId: version.id,
          weightedMarks: Number(version.marks) || 2,
          options: version.options,
        });
      }
    }

    totalMarks = candidateQuestions.reduce((acc, q) => acc + q.weightedMarks, 0);
    sittingPaperCache.set(sittingId, {
      candidateQuestions,
      totalMarks,
      cachedAt: now.getTime(),
    });
  }

  const startResult = await prisma.$transaction(async (tx) => {
    // Serialize starts for this candidate/sitting. The latest attempt is
    // reloaded after the lock so a concurrent request cannot burn a retake.
    await tx.$queryRaw`SELECT id FROM sittings WHERE id = ${sittingId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM exams WHERE id = ${sitting.examId} FOR UPDATE`;
    const [lockedSitting, lockedExam] = await Promise.all([
      tx.sitting.findUnique({
        where: { id: sittingId },
        select: {
          id: true,
          status: true,
          startsAt: true,
          endsAt: true,
          durationMin: true,
          lateGraceMin: true,
          isPublic: true,
        },
      }),
      tx.exam.findUnique({
        where: { id: sitting.examId },
        select: {
          id: true,
          status: true,
          settings: true,
          publicClosesAt: true,
          audience: true,
        },
      }),
    ]);
    if (!lockedSitting || !lockedExam) throw Errors.notFound('Sitting');
    const focusPolicy = resolveInfractionPolicy(lockedExam.settings, examSettings);
    const lockedNow = new Date();
    const lockedWindow = { ...lockedSitting, exam: lockedExam };
    const paperWindow = () => ({
      ...sitting,
      status: lockedWindow.status,
      startsAt: lockedWindow.startsAt,
      endsAt: lockedWindow.endsAt,
      durationMin: lockedWindow.durationMin,
      lateGraceMin: lockedWindow.lateGraceMin,
      exam: {
        ...sitting.exam,
        status: lockedExam.status,
        settings: lockedExam.settings,
        publicClosesAt: lockedExam.publicClosesAt,
        audience: lockedExam.audience,
      },
    });

    const paperInclude = {
      questions: {
        orderBy: { position: 'asc' as const },
        include: {
          section: true,
          questionVersion: {
            include: {
              stemMedia: true,
              question: true,
              options: { orderBy: { position: 'asc' as const }, include: { media: true } },
            },
          },
        },
      },
      answers: true,
    };
    const loadLatest = () => tx.attempt.findFirst({
      where: { sittingId, studentId: userId, status: { not: 'NOT_STARTED' } },
      orderBy: { attemptNo: 'desc' },
      include: paperInclude,
    });
    let latest = await loadLatest();
    let reconciledClosedAttempt = false;

    // A submit only locks the attempt row. Lock it before deciding to resume,
    // then re-read so a concurrent final submit cannot be overwritten by a
    // stale active response or followed by a late RESUME event.
    if (latest) {
      await tx.$queryRaw`SELECT id FROM attempts WHERE id = ${latest.id} FOR UPDATE`;
      latest = await loadLatest();
    }

    if (latest && isActiveAttemptStatus(latest.status)) {
      const closure = attemptClosureReason(latest, lockedWindow, focusPolicy, lockedNow);
      if (closure) {
        try {
          await scoreAttempt(tx, latest.id, {
            auto: true,
            endedReason: closure,
            policy: focusPolicy,
          });
          reconciledClosedAttempt = true;
        } catch (error) {
          await handleClosedAttemptError(error, tx, latest.id);
        }
        latest = await loadLatest();
      }
    }

    let attemptWriteStarted = false;
    try {
    const lockedClose = sittingCloseForAttempt(lockedWindow);
    const windowClosed = lockedWindow.status === 'CLOSED' || lockedWindow.status === 'CANCELLED' ||
      isSittingPastClose(lockedClose, lockedNow);
    if (windowClosed) {
      // The score above must commit even though this request cannot start a
      // new attempt. Return a marker and throw after the transaction commits.
      if (reconciledClosedAttempt) return { closed: true };
      throw Errors.conflict('SITTING_CLOSED', 'This exam sitting is no longer active as the scheduled time has elapsed.');
    }
    if (lockedWindow.status === 'SCHEDULED' && lockedNow < lockedWindow.startsAt) {
      throw Errors.conflict('SITTING_NOT_STARTED', 'This examination has not started yet.');
    }
    if (lockedWindow.status !== 'OPEN' && lockedWindow.status !== 'SCHEDULED') {
      throw Errors.conflict('SITTING_CLOSED', 'This exam sitting is no longer active.');
    }
    if (lockedExam.status !== 'APPROVED' && lockedExam.status !== 'LOCKED') {
      throw Errors.conflict('EXAM_NOT_ACTIVE', 'This examination is currently disabled or not published.');
    }
    if (lockedWindow.status === 'SCHEDULED' && lockedNow >= lockedWindow.startsAt) {
      await tx.sitting.update({ where: { id: sittingId }, data: { status: 'OPEN' } });
      lockedWindow.status = 'OPEN';
    }

    if (latest && isActiveAttemptStatus(latest.status)) {
      await tx.attemptEvent.create({
        data: {
          attemptId: latest.id,
          type: 'RESUME',
          clientTs: lockedNow,
          receivedAt: lockedNow,
        },
      }).catch(() => {});
      return { attempt: latest, resumed: true, adminRetake: false, window: paperWindow() };
    }

    // If the attempt changed while this request was waiting for the lock,
    // validate the code before allowing a retake or a new attempt.
    if (!accessCodeValidated) {
      await validateAccessCode();
    }

    let adminRetake = false;
    if (latest) {
      if (isCompletedAttemptStatus(latest.status)) {
        const retakePolicy = resolveRetakePolicy(lockedExam.settings);
        const attemptCount = await tx.attempt.count({
          where: { sittingId, studentId: userId, status: { not: 'NOT_STARTED' } },
        });
        const access = resolveAttemptAccess(latest, retakePolicy, focusPolicy, attemptCount);
        adminRetake = access.adminRetake;
        assertAttemptAccessAllowed(access, retakePolicy);
      } else if (latest.status !== 'NOT_STARTED') {
        throw Errors.conflict('ATTEMPT_NOT_ACTIVE', 'This attempt is no longer active.');
      }
      // NOT_STARTED placeholders were excluded by loadLatest and do not consume
      // an attempt or block the candidate from starting.
    }

    if (!adminRetake) {
      const candidateUser = await tx.user.findUnique({
        where: { id: userId },
        select: { createdAt: true },
      });
      const wasCreatedDuringSitting = candidateUser &&
        candidateUser.createdAt >= new Date(lockedWindow.startsAt.getTime() - 30 * 60_000);
      const graceMins = lockedWindow.lateGraceMin ?? 15;
      if (!wasCreatedDuringSitting && lockedNow > new Date(lockedWindow.startsAt.getTime() + graceMins * 60_000)) {
        throw Errors.conflict('GRACE_PERIOD_EXPIRED', 'The entry grace period for this examination schedule has expired. You are blocked from starting this examination.');
      }
    }

    const deadlineAt = attemptDeadline(lockedNow, lockedWindow.durationMin, lockedClose);
    const nextAttemptNo = (latest?.attemptNo ?? 0) + 1;
    const placeholder = await tx.attempt.findFirst({
      where: {
        sittingId,
        studentId: userId,
        attemptNo: nextAttemptNo,
        status: 'NOT_STARTED',
      },
      select: {
        id: true,
        _count: { select: { questions: true, answers: true, results: true } },
      },
    });
    if (placeholder && Object.values(placeholder._count).some((count) => count > 0)) {
      throw Errors.conflict(
        'INVALID_NOT_STARTED_ATTEMPT',
        'A not-started row already contains exam data. Contact an administrator before starting.',
      );
    }

    const attemptValues = {
      attemptNo: nextAttemptNo,
      status: 'IN_PROGRESS' as const,
      startedAt: lockedNow,
      deadlineAt,
      questionCount: candidateQuestions.length,
      totalMarks: new Prisma.Decimal(totalMarks),
      sessionId: sessionId || null,
      ipStart: clientIp || null,
    };
    // Reuse an empty legacy placeholder so it neither consumes a real attempt
    // nor violates the (sitting, student, attemptNo) uniqueness constraint.
    attemptWriteStarted = true;
    const attempt = placeholder
      ? await tx.attempt.update({
          where: { id: placeholder.id },
          data: {
            ...attemptValues,
            submittedAt: null,
            endedReason: null,
            extraMinutes: 0,
            pausedAt: null,
            pausedTotalSec: 0,
            tabSwitchCount: 0,
            retakeGrantedAt: null,
            lastSyncSeq: BigInt(0),
            version: 0,
          },
        })
      : await tx.attempt.create({
          data: { ...attemptValues, sittingId, studentId: userId },
        });

    // Section-based question assignment & shuffling
    // Each section preserves its sequential boundary (Section 1 -> Section 2 -> etc.)
    // Questions are shuffled strictly WITHIN each section if shuffleQuestions is enabled.
    const sectionGroups = new Map<string, PaperQuestionItem[]>();
    for (const q of candidateQuestions) {
      if (!sectionGroups.has(q.sectionId)) {
        sectionGroups.set(q.sectionId, []);
      }
      sectionGroups.get(q.sectionId)!.push(q);
    }

    const questionsToAssign: PaperQuestionItem[] = [];
    for (const section of sitting.exam.sections) {
      const secQuestions = sectionGroups.get(section.id) || [];
      if (secQuestions.length > 0) {
        questionsToAssign.push(
          ...(examSettings.shuffleQuestions ? shuffle([...secQuestions]) : secQuestions)
        );
      }
    }
    for (const [secId, secQuestions] of sectionGroups.entries()) {
      if (!sitting.exam.sections.some((s: any) => s.id === secId)) {
        questionsToAssign.push(
          ...(examSettings.shuffleQuestions ? shuffle([...secQuestions]) : secQuestions)
        );
      }
    }

    if (questionsToAssign.length > 0) {
      await tx.attemptQuestion.createMany({
        data: questionsToAssign.map((q, idx) => ({
          attemptId: attempt.id,
          position: idx + 1,
          questionVersionId: q.questionVersionId,
          sectionId: q.sectionId,
          weightedMarks: new Prisma.Decimal(q.weightedMarks),
          optionOrder: examSettings.shuffleOptions
            ? shuffle(q.options.map((o) => o.position))
            : q.options.map((o) => o.position),
        })),
      });
    }

    const created = await tx.attempt.findUnique({ where: { id: attempt.id }, include: paperInclude });
    if (!created) throw Errors.notFound('Attempt');
    await tx.attemptEvent.create({
      data: {
        attemptId: created.id,
        type: 'START',
        clientTs: lockedNow,
        receivedAt: lockedNow,
      },
    }).catch(() => {});
    return { attempt: created, resumed: false, adminRetake, window: paperWindow() };
    } catch (error) {
      // Before the first write, preserve a successful reconciliation and return
      // the original access/schedule error after commit. Once a write starts,
      // any failure must roll back the whole start/retake transaction.
      if (reconciledClosedAttempt && !attemptWriteStarted) return { closed: true, error };
      throw error;
    }
  }, { timeout: 30000, maxWait: 10000 });

  if ('closed' in startResult) {
    if (startResult.error) throw startResult.error;
    throw Errors.conflict('SITTING_CLOSED', 'This exam sitting is no longer active as the scheduled time has elapsed.');
  }
  const createdAttempt = startResult.attempt;
  (createdAttempt as any).sitting = startResult.window;
  return await formatAttemptPaper(createdAttempt, startResult.window.durationMin);
}

function extractText(val: any): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'object' && typeof val.text === 'string') return val.text;
  return String(val);
}

async function formatAttemptPaper(attempt: any, defaultDurationMin: number) {
  const examSettings = await getGroup('exam');
  const focusPolicy = resolveInfractionPolicy(attempt.sitting?.exam?.settings, examSettings);
  const answersMap = new Map<string, { positions: number[]; flagged: boolean }>();
  for (const ans of attempt.answers || []) {
    answersMap.set(ans.questionVersionId, {
      positions: readSelectedPositions(ans.value),
      flagged: Boolean(ans.flagged),
    });
  }

  const effectiveDeadline = effectiveAttemptDeadline(
    attempt.deadlineAt,
    sittingCloseForAttempt(attempt.sitting),
  );
  const remainingSec = effectiveDeadline
    ? Math.max(0, Math.floor((effectiveDeadline.getTime() - Date.now()) / 1000))
    : defaultDurationMin * 60;

  const questions = (attempt.questions || []).map((q: any) => {
    const version = q.questionVersion;
    const optionsByPosition = new Map(version.options.map((opt: any) => [opt.position, opt]));
    const saved = answersMap.get(version.id);

    // Option ordering: according to candidate's assigned randomized optionOrder
    const optionOrder: number[] = q.optionOrder?.length
      ? q.optionOrder
      : version.options.map((o: any) => o.position);

    const orderedOptions = optionOrder
      .map((pos) => optionsByPosition.get(pos))
      .filter(Boolean)
      .map((opt: any, idx: number) => ({
        id: String.fromCharCode(65 + idx), // A, B, C, D label
        position: opt.position,
        text: extractText(opt.body),
        mediaUrl: opt.media ? mediaUrl(opt.media.id) : null,
      }));

    return {
      position: q.position,
      questionVersionId: version.id,
      sectionId: q.sectionId,
      sectionTitle: q.section?.title || null,
      sectionPosition: q.section?.position ?? null,
      text: extractText(version.stem),
      marks: Number(q.weightedMarks),
      hasMath: Boolean(version.hasMath),
      stemMediaUrl: version.stemMedia ? mediaUrl(version.stemMedia.id) : null,
      stemMedia: mediaView(version.stemMedia),
      answerFormat: version.question?.answerFormat || 'MCQ_SINGLE',
      options: orderedOptions,
      selectedPositions: saved?.positions || [],
      isFlagged: saved?.flagged || false,
    };
  });

  const rawSections = attempt.sitting?.exam?.sections || [];
  const questionsPerSection = new Map<string, number>();
  for (const q of questions) {
    if (q.sectionId) {
      questionsPerSection.set(q.sectionId, (questionsPerSection.get(q.sectionId) || 0) + 1);
    }
  }

  const sections = rawSections.map((sec: any) => ({
    id: sec.id,
    title: sec.title,
    position: sec.position,
    timerMode: sec.timerMode,
    minutes: sec.minutes,
    weight: Number(sec.weight || 1),
    questionCount: questionsPerSection.get(sec.id) ?? (sec._count?.questions ?? 0),
  }));

  let studentInfo = attempt.student;
  if (!studentInfo && attempt.studentId) {
    studentInfo = await prisma.user.findUnique({
      where: { id: attempt.studentId },
      select: { id: true, names: true },
    }).catch(() => null);
  }

  return {
    attemptId: attempt.id,
    sittingId: attempt.sittingId,
    studentId: attempt.studentId || studentInfo?.id || null,
    studentName: studentInfo?.names || null,
    status: attempt.status,
    startedAt: attempt.startedAt,
    deadlineAt: effectiveDeadline,
    endsAt: attempt.sitting ? sittingCloseForAttempt(attempt.sitting) : null,
    antiCheatEnabled: focusPolicy.antiCheatEnabled,
    tabSwitchCount: attempt.tabSwitchCount ?? 0,
    tabSwitchLimit: focusPolicy.tabSwitchLimit,
    autosaveSeconds: examSettings.autosaveSeconds,
    heartbeatSeconds: examSettings.heartbeatSeconds,
    courseCode: attempt.sitting?.exam?.course?.code || attempt.sitting?.exam?.title || 'CBT Course',
    courseTitle: attempt.sitting?.exam?.course?.title || attempt.sitting?.exam?.title || 'CBT Examination',
    instructions: attempt.sitting?.exam?.instructions || null,
    remainingSec,
    totalQuestions: questions.length,
    sections,
    questions,
  };
}

export async function getAttemptPaper(userId: string, attemptId: string) {
  const loadAttempt = () => prisma.attempt.findFirst({
    where: { id: attemptId, studentId: userId },
    include: {
      sitting: {
        include: {
          exam: {
            include: {
              course: true,
              sections: {
                orderBy: { position: 'asc' },
              },
            },
          },
        },
      },
      questions: {
        orderBy: { position: 'asc' },
        include: {
          section: true,
          questionVersion: {
            include: {
              stemMedia: true,
              question: true,
              options: { orderBy: { position: 'asc' }, include: { media: true } },
            },
          },
        },
      },
      answers: true,
    },
  });
  let attempt = await loadAttempt();

  if (!attempt) throw Errors.notFound('Attempt');

  if (attempt && isActiveAttemptStatus(attempt.status)) {
    const examSettings = await getGroup('exam');
    const focusPolicy = resolveInfractionPolicy(attempt.sitting.exam.settings, examSettings);
    const closure = attemptClosureReason(attempt, attempt.sitting, focusPolicy, new Date());
    if (closure) {
      try {
        await prisma.$transaction((tx) =>
          scoreAttempt(tx, attempt.id, { auto: true, endedReason: closure, policy: focusPolicy }),
        );
      } catch (error) {
        await handleClosedAttemptError(error, prisma, attempt.id);
      }
      attempt = await loadAttempt() ?? attempt;
    }
  }

  return await formatAttemptPaper(attempt, attempt.sitting.durationMin);
}

export async function saveAnswer(
  userId: string,
  attemptId: string,
  body: {
    questionVersionId: string;
    selectedPositions: number[];
    flagged?: boolean;
    clientSeq?: number;
  },
) {
  const attempt = await prisma.attempt.findFirst({
    where: { id: attemptId, studentId: userId },
    select: {
      id: true,
      status: true,
      deadlineAt: true,
      tabSwitchCount: true,
      sitting: { select: { status: true, endsAt: true, isPublic: true, exam: { select: { publicClosesAt: true, audience: true, settings: true } } } },
    },
  });

  if (!attempt) throw Errors.notFound('Attempt');
  if (!isActiveAttemptStatus(attempt.status)) {
    throw Errors.conflict('ATTEMPT_NOT_ACTIVE', 'This exam attempt is no longer active.');
  }

  const examSettings = await getGroup('exam');
  const focusPolicy = resolveInfractionPolicy(attempt.sitting.exam.settings, examSettings);
  const now = new Date();
  const closure = attemptClosureReason(attempt, attempt.sitting, focusPolicy, now);
  if (closure) {
    try {
      await prisma.$transaction((tx) =>
        scoreAttempt(tx, attempt.id, { auto: true, endedReason: closure, policy: focusPolicy }),
      );
    } catch (error) {
      await handleClosedAttemptError(error, prisma, attempt.id);
    }
    throw Errors.conflict(
      closure === 'EXPIRED' ? 'TIME_EXPIRED' : 'ATTEMPT_NOT_ACTIVE',
      closure === 'EXPIRED'
        ? 'Time is up. Your answers were submitted automatically.'
        : 'This attempt was automatically submitted because its window or focus-loss limit ended.',
    );
  }
  let savedAt = now;
  let savedSeq = BigInt(0);

  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM attempts WHERE id = ${attemptId} FOR UPDATE`;
    const current = await tx.attempt.findUnique({
      where: { id: attemptId },
      select: {
        status: true,
        deadlineAt: true,
        tabSwitchCount: true,
        lastSyncSeq: true,
        sitting: { select: { status: true, endsAt: true, isPublic: true, exam: { select: { publicClosesAt: true, audience: true, settings: true } } } },
      },
    });
    if (!current) throw Errors.notFound('Attempt');
    if (!isActiveAttemptStatus(current.status)) {
      throw Errors.conflict('ATTEMPT_NOT_ACTIVE', 'This exam attempt is no longer active.');
    }

    const assigned = await tx.attemptQuestion.findUnique({
      where: { attemptId_questionVersionId: { attemptId, questionVersionId: body.questionVersionId } },
      select: { questionVersionId: true },
    });
    if (!assigned) throw Errors.badRequest('UNKNOWN_QUESTION', 'That question is not part of this attempt.');

    const currentNow = new Date();
    const currentPolicy = resolveInfractionPolicy(current.sitting.exam.settings, examSettings);
    const currentClosure = attemptClosureReason(current, current.sitting, currentPolicy, currentNow);
    if (currentClosure) {
      await scoreAttempt(tx, attemptId, {
        auto: true,
        endedReason: currentClosure,
        policy: currentPolicy,
      });
      return { closed: currentClosure };
    }

    const clientSeq = (current.lastSyncSeq ?? BigInt(0)) + BigInt(1);
    savedAt = currentNow;
    savedSeq = clientSeq;

    await tx.answer.upsert({
      where: {
        attemptId_questionVersionId: {
          attemptId,
          questionVersionId: body.questionVersionId,
        },
      },
      create: {
        attemptId,
        questionVersionId: body.questionVersionId,
        value: { selected: body.selectedPositions },
        flagged: body.flagged ?? false,
        clientSeq,
        answeredAt: currentNow,
      },
      update: {
        value: { selected: body.selectedPositions },
        ...(body.flagged !== undefined ? { flagged: body.flagged } : {}),
        clientSeq,
        answeredAt: currentNow,
      },
    });

    await tx.answerEvent.create({
      data: {
        attemptId,
        questionVersionId: body.questionVersionId,
        value: { selected: body.selectedPositions },
        clientSeq,
        clientTs: currentNow,
      },
    });
    await tx.attempt.update({
      where: { id: attemptId },
      data: { lastSyncSeq: clientSeq, version: { increment: 1 } },
    });
    return { closed: null };
  }, { timeout: 30000, maxWait: 10000 });

  if (outcome.closed) {
    throw Errors.conflict(
      outcome.closed === 'EXPIRED' ? 'TIME_EXPIRED' : 'ATTEMPT_NOT_ACTIVE',
      outcome.closed === 'EXPIRED'
        ? 'Time is up. Your answers were submitted automatically.'
        : 'This attempt was automatically submitted because its window or focus-loss limit ended.',
    );
  }

  return { success: true, savedAt: savedAt.toISOString(), clientSeq: Number(savedSeq) };
}

export async function submitAttempt(
  userId: string,
  attemptId: string,
  options: { endedReason?: 'STUDENT_SUBMIT' | 'AUTO_SUBMIT' } = {},
) {
  const attempt = await prisma.attempt.findFirst({
    where: { id: attemptId, studentId: userId },
    include: {
      sitting: {
        include: {
          exam: {
            include: {
              course: true,
            },
          },
        },
      },
      student: true,
      results: { where: { isCurrent: true } },
    },
  });

  if (!attempt) throw Errors.notFound('Attempt');

  const refCode = `BC-${attempt.id.slice(0, 4).toUpperCase()}-${attempt.id.slice(-4).toUpperCase()}`;
  const courseCode = attempt.sitting.exam.course?.code || attempt.sitting.exam.title;
  const courseTitle = attempt.sitting.exam.course?.title || attempt.sitting.exam.title;

  const now = new Date();
  const scoreSummary = await prisma.$transaction(async (tx) => {
    return scoreAttempt(tx, attemptId, {
      auto: options.endedReason === 'AUTO_SUBMIT',
      endedReason: options.endedReason || 'STUDENT_SUBMIT',
    });
  }, { timeout: 30000, maxWait: 10000 });
  const fresh = await prisma.attempt.findFirst({
    where: { id: attemptId, studentId: userId },
    select: { submittedAt: true, status: true },
  });

  const examSettings = await getGroup('exam');
  const allowImmediate = examSettings.immediateResultDisplay ?? false;

  return {
    refCode,
    attemptId: attempt.id,
    sittingId: attempt.sittingId,
    studentName: attempt.student.names,
    courseCode,
    courseTitle,
    submittedAt: (fresh?.submittedAt ?? now).toISOString(),
    score: allowImmediate ? scoreSummary : null,
  };
}

export async function getStudentResults(userId: string) {
  const student = await getStudentProfile(userId);
  const examSettings = await getGroup('exam');
  const allowImmediate = examSettings.immediateResultDisplay;

  // Fetch all current Results for attempts by this student
  // All results must pass through admin before publishing (status === 'RELEASED') except when immediateResultDisplay is enabled
  const results = await prisma.result.findMany({
    where: {
      isCurrent: true,
      attempt: {
        studentId: userId,
      },
      ...(!allowImmediate ? { status: 'RELEASED' } : {}),
    },
    include: {
      attempt: {
        include: {
          flags: {
            where: { ruleKey: 'MALPRACTICE_HELD' },
            select: { id: true, ruleKey: true, details: true },
          },
          sitting: {
            include: {
              exam: {
                include: {
                  course: true,
                  session: true,
                },
              },
            },
          },
        },
      },
    },
    orderBy: { scoredAt: 'desc' },
  });

  type ResultItem = {
    code: string;
    title: string;
    attemptId?: string;
    examScore: number;
    rawScore: number;
    maxScore: number;
    percent: number;
    scoreLabel: string;
    remark: 'Pass' | 'Fail' | 'Withheld';
    passed: boolean;
    level: string;
    semester: string;
    session: string;
    scoredAt: string;
    status: string;
    isHeld?: boolean;
    holdReason?: string;
    canReviewScript?: boolean;
  };

  const list: ResultItem[] = [];

  for (const r of results) {
    const exam = r.attempt.sitting.exam;
    const course = exam.course;
    const percent = Math.round(Number(r.percent));
    const rawScore = Number(r.rawScore);
    const maxScore = Number(r.maxScore);
    const passThreshold = exam.passMark != null ? Number(exam.passMark) : 40;
    const passed = percent >= passThreshold;
    const heldFlag = r.attempt.flags && r.attempt.flags.length > 0 ? r.attempt.flags[0] : null;
    const isHeld = !!heldFlag || (r.status as string) === 'HELD';
    const heldDetails = heldFlag?.details as any;

    list.push({
      code: course?.code || exam.title,
      title: course?.title || exam.title,
      attemptId: r.attempt.id,
      examScore: isHeld ? 0 : percent,
      rawScore: isHeld ? 0 : rawScore,
      maxScore,
      percent: isHeld ? 0 : percent,
      scoreLabel: isHeld ? 'WITHHELD' : `${rawScore} / ${maxScore}`,
      remark: isHeld ? 'Withheld' : (passed ? 'Pass' : 'Fail'),
      passed: isHeld ? false : passed,
      level: course?.level ? `${course.level} Level` : 'Undergraduate',
      semester: 'Harmattan (1st)',
      session: exam.session?.name || '2026/2027',
      scoredAt: r.scoredAt.toISOString(),
      status: isHeld ? 'HELD' : r.status,
      isHeld,
      holdReason: isHeld ? (heldDetails?.reason || 'Result withheld for malpractice review') : undefined,
      canReviewScript: !isHeld,
    });
  }

  const dbSessions = await prisma.academicSession.findMany({
    select: { name: true, isCurrent: true },
    orderBy: { startsOn: 'desc' },
  });
  const sessionSet = new Set<string>();
  for (const r of list) {
    if (r.session) sessionSet.add(r.session);
  }
  const currentDbSession = dbSessions.find((s) => s.isCurrent)?.name;
  if (currentDbSession && list.some((r) => r.session === currentDbSession)) {
    sessionSet.add(currentDbSession);
  }
  if (sessionSet.size === 0 && currentDbSession) {
    sessionSet.add(currentDbSession);
  }
  const availableSessions = Array.from(sessionSet);

  return {
    student,
    results: list,
    availableSessions,
    currentSession: currentDbSession || availableSessions[0] || undefined,
    summary: {
      totalCourses: list.length,
      passedCourses: list.filter((l) => l.passed).length,
      failedCourses: list.filter((l) => !l.passed).length,
    },
  };
}

export async function recordHeartbeat(userId: string, attemptId: string, payload?: any) {
  const heartbeatSelect = {
    id: true,
    status: true,
    deadlineAt: true,
    extraMinutes: true,
    pausedAt: true,
    tabSwitchCount: true,
    sitting: {
      select: {
        status: true,
        endsAt: true,
        isPublic: true,
        exam: { select: { publicClosesAt: true, audience: true, settings: true } },
      },
    },
  } as const;
  let attempt = await prisma.attempt.findFirst({
    where: { id: attemptId, studentId: userId },
    select: heartbeatSelect,
  });

  if (!attempt) throw Errors.notFound('Attempt');

  const now = new Date();
  const examSettings = await getGroup('exam');
  const focusPolicy = resolveInfractionPolicy(attempt.sitting.exam.settings, examSettings);
  const closure = attemptClosureReason(attempt, attempt.sitting, focusPolicy, now);
  if (closure) {
    try {
      await prisma.$transaction((tx) =>
        scoreAttempt(tx, attempt.id, {
          auto: true,
          endedReason: closure,
          policy: focusPolicy,
        }),
      );
    } catch (error) {
      await handleClosedAttemptError(error, prisma, attemptId);
    }
    attempt = await prisma.attempt.findFirst({
      where: { id: attemptId, studentId: userId },
      select: heartbeatSelect,
    }) ?? attempt;
  }
  let status = attempt.status;
  const effectiveDeadline = effectiveAttemptDeadline(
    attempt.deadlineAt,
    sittingCloseForAttempt(attempt.sitting),
  );

  const lastWrite = lastHeartbeatEventDbWrite.get(attemptId) || 0;
  // Write HEARTBEAT to attempt_events at most once per 60 seconds per active attempt.
  if (isActiveAttemptStatus(status) && now.getTime() - lastWrite >= 60_000) {
    lastHeartbeatEventDbWrite.set(attemptId, now.getTime());
    const eventResult = await recordAttemptClientEvent(
      attemptId,
      'HEARTBEAT',
      (payload?.meta || null) as Prisma.InputJsonValue,
      focusPolicy,
    ).catch(() => null);
    if (eventResult) status = eventResult.status;
    else if (lastHeartbeatEventDbWrite.get(attemptId) === now.getTime()) {
      lastHeartbeatEventDbWrite.delete(attemptId);
    }
  }

  // Fetch latest intervention message sent by invigilator if any
  const latestMessage = await prisma.intervention.findFirst({
    where: { attemptId, action: 'MESSAGE' },
    orderBy: { createdAt: 'desc' },
  });

  return {
    status,
    deadlineAt: effectiveDeadline,
    extraMinutes: attempt.extraMinutes,
    isPaused: status === 'PAUSED',
    tabSwitchCount: attempt.tabSwitchCount,
    tabSwitchLimit: focusPolicy.tabSwitchLimit,
    endsAt: sittingCloseForAttempt(attempt.sitting),
    message: latestMessage
      ? {
          id: latestMessage.id,
          text: (latestMessage.params as any)?.message || latestMessage.reason,
          sentAt: latestMessage.createdAt,
        }
      : null,
  };
}

export async function recordAttemptEvent(
  userId: string,
  attemptId: string,
  body: { type: string; payload?: any; count?: number },
) {
  const attempt = await prisma.attempt.findFirst({
    where: { id: attemptId, studentId: userId },
    select: { id: true, status: true },
  });
  if (!attempt) throw Errors.notFound('Attempt');

  const eventType = body.type || 'CLIENT_EVENT';
  if (eventType === 'TAB_SWITCH') {
    const result = await recordTabSwitchViolation(attemptId);
    return {
      success: result.recorded,
      tabSwitchCount: result.tabSwitchCount,
      tabSwitchLimit: result.tabSwitchLimit,
      status: result.status,
      autoSubmitted: result.autoSubmitted,
    };
  }

  if (!isActiveAttemptStatus(attempt.status)) {
    throw Errors.conflict('ATTEMPT_NOT_ACTIVE', 'This exam attempt is no longer active.');
  }
  const result = await recordAttemptClientEvent(
    attemptId,
    eventType,
    (body.payload || (body.count !== undefined ? { count: body.count } : null)) as Prisma.InputJsonValue,
  );
  return {
    success: result.recorded,
    status: result.status,
    autoSubmitted: result.autoSubmitted,
  };
}

export async function getStudentAttemptScript(userId: string, attemptId: string) {
  const attempt = await prisma.attempt.findUnique({
    where: { id: attemptId },
    include: {
      sitting: true,
      results: {
        where: { isCurrent: true },
        select: { status: true },
      },
    },
  });

  if (!attempt || attempt.studentId !== userId) {
    throw Errors.notFound('Attempt');
  }

  const examSettings = await getGroup('exam');
  const allowImmediate = Boolean(examSettings.immediateResultDisplay);
  const isReleased = attempt.results.some((r) => r.status === 'RELEASED');

  if (!allowImmediate && !isReleased) {
    throw Errors.forbidden(
      'RESULT_NOT_RELEASED',
      'The examination script cannot be reviewed until official results are released by the administrator.',
    );
  }

  return await buildAttemptScriptPayload(attemptId);
}
