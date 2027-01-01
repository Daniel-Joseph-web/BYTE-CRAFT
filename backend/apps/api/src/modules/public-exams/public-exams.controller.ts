import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { Request, Response } from 'express';
import { Prisma } from '@bytecraft/db';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { Errors } from '../../lib/errors';
import { uuidParam, blankToUndef } from '../../lib/http';
import {
  attemptClosureReason,
  attemptDeadline,
  effectiveAttemptDeadline,
  sittingCloseForAttempt,
  isActiveAttemptStatus,
  isCompletedAttemptStatus,
  resolveAttemptAccess,
  isSittingPastClose,
  resolveRetakePolicy,
  resolveInfractionPolicy,
} from '../../lib/exam-policy';
import { mediaUrl, mediaView } from '../../lib/media';
import { publishRealtimeEvent } from '../../lib/realtime';
import { bearerToken, signAttemptToken, verifyAttemptToken } from './attempt-token';
import { readSelectedPositions, scoreAttempt, handleClosedAttemptError, type ScoreSummary } from './scoring';
import { recordTabSwitchViolation, recordAttemptClientEvent, InfractionPolicy } from './attempt-security';

const startSchema = z.object({
  name: z.string().trim().min(2, 'Enter your full name.').max(120),
  email: z.preprocess(blankToUndef, z.string().trim().email().max(200).optional()),
  accessCode: z.preprocess(blankToUndef, z.string().trim().max(64).optional()),
});

const answerSchema = z
  .object({
    questionVersionId: z.string().trim().min(1),
    positions: z.array(z.coerce.number().int()).optional(),
    selectedPositions: z.array(z.coerce.number().int()).optional(),
    flagged: z.boolean().optional(),
    clientSeq: z.coerce.number().int().optional(),
  })
  .passthrough()
  .transform((data) => ({
    questionVersionId: data.questionVersionId,
    positions: data.positions ?? data.selectedPositions ?? [],
    flagged: data.flagged,
    clientSeq: data.clientSeq,
  }));

const examMetaInclude = {
  course: { select: { id: true, code: true, title: true, level: true } },
  subject: { select: { id: true, name: true, code: true, level: true, institution: true } },
  sections: {
    orderBy: { position: 'asc' as const },
    include: { _count: { select: { questions: true } } },
  },
  sittings: {
    where: { isPublic: true, status: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'desc' },
  },
} satisfies Prisma.ExamInclude;

type ExamMeta = Prisma.ExamGetPayload<{ include: typeof examMetaInclude }>;

const settingsOf = (exam: { settings: Prisma.JsonValue }) =>
  exam.settings && typeof exam.settings === 'object' && !Array.isArray(exam.settings)
    ? (exam.settings as Record<string, unknown>)
    : {};

const boolSetting = (settings: Record<string, unknown>, key: string, fallback: boolean) =>
  typeof settings[key] === 'boolean' ? (settings[key] as boolean) : fallback;

type PublicDbClient = Prisma.TransactionClient | typeof prisma;

const infractionPolicy = (exam: { settings: Prisma.JsonValue }): InfractionPolicy =>
  resolveInfractionPolicy(settingsOf(exam));

function windowState(exam: { publicOpensAt: Date | null; publicClosesAt: Date | null; sittings?: { status: string; startsAt: Date; endsAt: Date | null }[] }, now = new Date()) {
  const sittings = exam.sittings ?? [];
  const isClosedSitting = (s: { status: string; endsAt: Date | null }) =>
    s.status === 'CLOSED' || s.status === 'CANCELLED' || isSittingPastClose(s.endsAt, now);

  // Exam-level dates are the outer public-window boundary. Sitting dates can
  // narrow it, but must not accidentally make a closed exam available again.
  if (exam.publicClosesAt && now >= exam.publicClosesAt) return 'CLOSED' as const;
  if (exam.publicOpensAt) {
    const buffered = new Date(exam.publicOpensAt.getTime() - 15 * 60_000);
    if (now < buffered) return 'NOT_OPEN' as const;
  }

  const available = sittings.filter((s) => !isClosedSitting(s));
  const hasCurrentSitting = available.some((s) =>
    (s.status === 'OPEN' || s.status === 'SCHEDULED') && s.startsAt <= now,
  );
  if (hasCurrentSitting) return 'OPEN' as const;

  const hasFutureSitting = available.some((s) =>
    (s.status === 'OPEN' || s.status === 'SCHEDULED') && s.startsAt > now,
  );
  if (hasFutureSitting) return 'NOT_OPEN' as const;

  if (sittings.length > 0 && sittings.every(isClosedSitting)) return 'CLOSED' as const;
  return 'OPEN' as const;
}

const questionCount = (exam: ExamMeta) =>
  exam.sections.reduce((total, section) => total + section._count.questions, 0);

const examMeta = (exam: ExamMeta) => {
  const settings = settingsOf(exam);
  const isApproved = exam.status === 'APPROVED' || exam.status === 'LOCKED';
  const state = isApproved ? windowState(exam) : ('NOT_OPEN' as const);

  return {
    slug: exam.publicSlug || exam.id,
    title: exam.title,
    kind: exam.kind,
    kindLabel: exam.kindLabel ?? exam.kind.replaceAll('_', ' ').toLowerCase(),
    status: exam.status,
    isScheduled: isApproved,
    course: exam.course,
    subject: exam.subject,
    ownerLabel: exam.subject
      ? `${exam.subject.name}${exam.subject.level ? ` (${exam.subject.level})` : ''}`
      : exam.course
        ? `${exam.course.code} — ${exam.course.title}`
        : exam.title,
    institutionName: exam.institutionName ?? exam.subject?.institution ?? null,
    levelLabel: exam.levelLabel ?? exam.subject?.level ?? null,
    examBoard: exam.examBoard,
    instructions: exam.instructions,
    durationMin: exam.durationMin,
    passMark: exam.passMark != null ? Number(exam.passMark) : null,
    questionCount: questionCount(exam),
    requiresCode: true,
    opensAt: exam.publicOpensAt,
    closesAt: exam.publicClosesAt,
    showResults: true,
    allowRetake: boolSetting(settings, 'allowRetake', false),
    state,
  };
};

const isUuid = (val: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

async function findPublicExam(slug: string) {
  let cleanSlug = String(slug || '').trim();
  try {
    cleanSlug = decodeURIComponent(cleanSlug).trim();
  } catch {}

  const validUuid = isUuid(cleanSlug);

  const orConditions: Prisma.ExamWhereInput[] = [
    { publicSlug: cleanSlug },
  ];
  if (validUuid) {
    orConditions.push({ id: cleanSlug });
    orConditions.push({ sittings: { some: { id: cleanSlug } } });
  }

  // Look up exam without audience constraint so any link shared with candidates resolves cleanly
  let exam = await prisma.exam.findFirst({
    where: {
      OR: orConditions,
    },
    include: examMetaInclude,
  });

  // 2. Case-insensitive, title, or course code lookup
  if (!exam) {
    exam = await prisma.exam.findFirst({
      where: {
        OR: [
          { publicSlug: { equals: cleanSlug, mode: 'insensitive' } },
          { title: { equals: cleanSlug, mode: 'insensitive' } },
          { course: { code: { equals: cleanSlug, mode: 'insensitive' } } },
          ...(validUuid ? [{ sittings: { some: { id: cleanSlug } } }, { id: cleanSlug }] : []),
        ],
      },
      include: examMetaInclude,
    });
  }

  // 3. Fallback: If not found and it is a valid UUID, check if a sitting exists with this ID or examId
  if (!exam && validUuid) {
    const sitting = await prisma.sitting.findFirst({
      where: {
        OR: [
          { id: cleanSlug },
          { examId: cleanSlug },
        ],
      },
      select: { examId: true, isPublic: true },
    });

    if (sitting) {
      exam = await prisma.exam.findUnique({
        where: { id: sitting.examId },
        include: examMetaInclude,
      });
    }
  }

  if (!exam) throw Errors.notFound('Exam');

  // Auto-heal missing publicSlug, accessCode, audience, or status on the exam
  const currentSettings = ((exam.settings ?? {}) as Record<string, any>);
  const needsSlug = !exam.publicSlug;
  const needsCode = !currentSettings.accessCode;
  const needsAudience = exam.audience !== 'PUBLIC';
  const needsApproval = exam.status !== 'APPROVED' && exam.status !== 'LOCKED';

  if (needsSlug || needsCode || needsAudience || needsApproval || !exam.publicAccessCodeHash) {
    let code = (currentSettings.accessCode as string | undefined)?.trim();
    let codeHash = exam.publicAccessCodeHash;
    if (!code) {
      code = Math.floor(100000 + Math.random() * 900000).toString();
      codeHash = await bcrypt.hash(code, 10);
    } else if (!codeHash) {
      codeHash = await bcrypt.hash(code, 10);
    }
    const updateData: Prisma.ExamUpdateInput = {
      ...(needsSlug ? { publicSlug: exam.id } : {}),
      ...(needsAudience ? { audience: 'PUBLIC' } : {}),
      ...(needsApproval ? { status: 'APPROVED', publishedAt: exam.publishedAt || new Date() } : {}),
      ...(needsCode || !exam.publicAccessCodeHash
        ? { settings: { ...currentSettings, accessCode: code }, publicAccessCodeHash: codeHash }
        : {}),
    };
    await prisma.exam.update({
      where: { id: exam.id },
      data: updateData,
    }).catch(() => {});
  }

  return exam;
}

export const getPublicExam = async (req: Request, res: Response) => {
  const slug = String(req.params.slug ?? '');
  const exam = await findPublicExam(slug);
  res.json({ data: examMeta(exam) });
};

// --- Attempt paper ---
const attemptInclude = {
  sitting: { include: { exam: { include: examMetaInclude } } },
  questions: {
    orderBy: { position: 'asc' as const },
    include: {
      section: true,
      questionVersion: {
        include: {
          question: { select: { answerFormat: true } },
          stemMedia: true,
          options: { orderBy: { position: 'asc' as const }, include: { media: true } },
        },
      },
    },
  },
  answers: true,
  results: { where: { isCurrent: true }, take: 1 },
} satisfies Prisma.AttemptInclude;

type AttemptWithPaper = Prisma.AttemptGetPayload<{ include: typeof attemptInclude }>;

const presentPaper = (attempt: AttemptWithPaper) => {
  const saved = new Map(attempt.answers.map((answer) => [answer.questionVersionId, answer]));
  return attempt.questions.map((question) => {
    const version = question.questionVersion;
    const optionsByPosition = new Map(version.options.map((option) => [option.position, option]));
    const savedAnswer = saved.get(version.id);
    return {
      questionVersionId: version.id,
      position: question.position,
      sectionId: question.sectionId,
      sectionTitle: question.section?.title ?? null,
      sectionPosition: question.section?.position ?? null,
      marks: Number(question.weightedMarks),
      answerFormat: version.question.answerFormat,
      stem: version.stem,
      stemMedia: mediaView(version.stemMedia),
      stemMediaUrl: version.stemMedia ? mediaUrl(version.stemMedia.id) : null,
      // Correct answers and explanations are never sent to a candidate.
      options: question.optionOrder
        .map((position) => optionsByPosition.get(position))
        .filter((option): option is NonNullable<typeof option> => Boolean(option))
        .map((option) => ({
          id: option.id,
          position: option.position,
          body: option.body,
          media: mediaView(option.media),
          mediaUrl: option.media ? mediaUrl(option.media.id) : null,
        })),
      saved: savedAnswer
        ? {
            positions: readSelectedPositions(savedAnswer.value),
            flagged: savedAnswer.flagged,
            clientSeq: Number(savedAnswer.clientSeq),
          }
        : null,
    };
  });
};

const remainingSec = (attempt: { deadlineAt: Date | null; sitting: Parameters<typeof sittingCloseForAttempt>[0] }) => {
  const deadline = effectiveAttemptDeadline(attempt.deadlineAt, sittingCloseForAttempt(attempt.sitting));
  return deadline ? Math.max(0, Math.floor((deadline.getTime() - Date.now()) / 1000)) : null;
};

const attemptResponse = (attempt: AttemptWithPaper, token: string) => {
  const settings = settingsOf(attempt.sitting.exam);
  const policy = infractionPolicy(attempt.sitting.exam);
  const current = attempt.results[0];
  // `showResults` hides the score from the candidate; the attempt token would
  // otherwise let them read it straight from this response.
  const reveal = boolSetting(settings, 'showResults', true);

  const rawSections = attempt.sitting.exam.sections || [];
  const questionsPerSection = new Map<string, number>();
  for (const q of attempt.questions) {
    if (q.sectionId) {
      questionsPerSection.set(q.sectionId, (questionsPerSection.get(q.sectionId) || 0) + 1);
    }
  }

  const sections = rawSections.map((sec) => ({
    id: sec.id,
    title: sec.title,
    position: sec.position,
    timerMode: sec.timerMode,
    minutes: sec.minutes,
    weight: Number(sec.weight) || 1,
    questionCount: questionsPerSection.get(sec.id) ?? (sec._count?.questions ?? 0),
  }));

  return {
    attemptId: attempt.id,
    sittingId: attempt.sittingId,
    token,
    status: attempt.status,
    startedAt: attempt.startedAt,
    deadlineAt: effectiveAttemptDeadline(attempt.deadlineAt, sittingCloseForAttempt(attempt.sitting)),
    remainingSec: remainingSec(attempt),
    questionCount: attempt.questionCount,
    totalMarks: Number(attempt.totalMarks),
    exam: examMeta(attempt.sitting.exam),
    antiCheatEnabled: policy.antiCheatEnabled,
    tabSwitchCount: attempt.tabSwitchCount ?? 0,
    tabSwitchLimit: policy.tabSwitchLimit,
    sections,
    questions: presentPaper(attempt),
    result:
      current && reveal
        ? {
            rawScore: Number(current.rawScore),
            maxScore: Number(current.maxScore),
            percent: Number(current.percent),
            grade: current.grade,
          }
        : null,
  };
};

const loadAttempt = async (id: string) => {
  const attempt = await prisma.attempt.findUnique({ where: { id }, include: attemptInclude });
  if (!attempt) throw Errors.notFound('Attempt');
  return attempt;
};

/** Verifies the scoped bearer token and that it belongs to this attempt. */
async function authorisedAttempt(req: Request) {
  const id = uuidParam(req, 'id');
  const payload = verifyAttemptToken(bearerToken(req.headers.authorization));
  if (payload.attemptId !== id) throw Errors.forbidden();
  const attempt = await loadAttempt(id);
  if (attempt.studentId !== payload.sub) throw Errors.forbidden();
  return attempt;
}

function tokenTtl(attempt: { deadlineAt: Date | null; sitting: Parameters<typeof sittingCloseForAttempt>[0] }) {
  const deadline = effectiveAttemptDeadline(attempt.deadlineAt, sittingCloseForAttempt(attempt.sitting));
  if (!deadline) return 4 * 60 * 60;
  return Math.max(60 * 60, Math.ceil((deadline.getTime() - Date.now()) / 1000) + 30 * 60);
}

async function resumeOrCreateSitting(exam: ExamMeta, client: PublicDbClient = prisma) {
  const now = new Date();
  // Re-read after the advisory lock; the exam payload may have been loaded
  // before another first-time candidate created the hidden sitting.
  const currentSittings = await client.sitting.findMany({
    where: { examId: exam.id, isPublic: true, status: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'desc' },
  });
  const available = currentSittings.filter((s) =>
    (s.status === 'OPEN' || s.status === 'SCHEDULED') &&
    !isSittingPastClose(sittingCloseForAttempt({ ...s, exam }), now),
  );
  const activeSitting =
    available.find((s) => s.startsAt <= now) || available[0];
  if (activeSitting) return activeSitting;
  // Should have been created at publish time; this keeps older public exams
  // (published before the hidden sitting existed) working.
  const durationMin = exam.durationMin ?? 60;
  return client.sitting.create({
    data: {
      examId: exam.id,
      startsAt: now,
      endsAt: exam.publicClosesAt,
      durationMin,
      timerMode: 'PER_STUDENT_START',
      lateGraceMin: 0,
      lateCutoffMin: 0,
      clockPolicy: 'RUNNING',
      maxPauseMin: 0,
      reconnectGraceSec: 300,
      venue: null,
      isPublic: true,
      deliveryMode: 'REMOTE',
      requireSeb: false,
      accessCodeHash: crypto.randomBytes(32).toString('hex'),
      status: 'OPEN',
    },
  });
}

async function createAttempt(
  exam: ExamMeta,
  sitting: { id: string; endsAt: Date | null },
  studentId: string,
  guestEmail: string | null,
) {
  const sittingId = sitting.id;
  const settings = settingsOf(exam);
  const shuffleQuestions = boolSetting(settings, 'shuffleQuestions', true);
  const shuffleOptions = boolSetting(settings, 'shuffleOptions', true);

  const sections = await prisma.examSection.findMany({
    where: { examId: exam.id },
    orderBy: { position: 'asc' },
    include: {
      questions: {
        orderBy: { position: 'asc' },
        include: { version: { include: { options: { orderBy: { position: 'asc' } } } } },
      },
    },
  });

  const planned: {
    versionId: string;
    sectionId: string;
    marks: number;
    optionOrder: number[];
  }[] = [];

  for (const section of sections) {
    const questions = section.questions.map((question) => {
      const marks = Number(question.version?.marks);
      return {
        versionId: question.questionVersionId,
        sectionId: section.id,
        marks: Number.isFinite(marks) && marks > 0 ? marks : 1,
        optionOrder: (shuffleOptions
          ? shuffle((question.version?.options || []).map((option) => option.position))
          : (question.version?.options || []).map((option) => option.position)),
      };
    });
    planned.push(...(shuffleQuestions ? shuffle(questions) : questions));
  }

  if (!planned.length) {
    throw Errors.conflict(
      'EXAM_HAS_NO_QUESTIONS',
      'This exam has no questions yet. Ask the examiner to add questions before sharing the link.',
    );
  }

  const totalMarks = Math.max(1, planned.reduce((sum, question) => sum + question.marks, 0));
  const result = await prisma.$transaction(async (tx) => {
    // Keep the same lock order as internal starts, grants, and schedule updates:
    // sitting -> exam -> attempt. Re-read both rows after locking so a concurrent
    // close or schedule change cannot leave a new attempt in a closed window.
    await tx.$queryRaw`SELECT id FROM sittings WHERE id = ${sittingId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM exams WHERE id = ${exam.id} FOR UPDATE`;
    const current = await tx.sitting.findUnique({
      where: { id: sittingId },
      select: {
        id: true,
        status: true,
        startsAt: true,
        endsAt: true,
        durationMin: true,
        isPublic: true,
        exam: {
          select: {
            id: true,
            status: true,
            settings: true,
            durationMin: true,
            publicOpensAt: true,
            publicClosesAt: true,
            audience: true,
          },
        },
      },
    });
    if (!current || current.exam.id !== exam.id) throw Errors.notFound('Sitting');

    const identity: Prisma.AttemptWhereInput[] = [
      { studentId },
      ...(guestEmail ? [{ guestEmail }] : []),
    ];
    const examAttemptsWhere: Prisma.AttemptWhereInput = {
      sitting: { examId: exam.id },
      OR: identity,
    };
    const activeWhere: Prisma.AttemptWhereInput = {
      ...examAttemptsWhere,
      status: { in: ['IN_PROGRESS', 'PAUSED'] },
    };
    const activeOrder = [{ createdAt: 'desc' as const }, { attemptNo: 'desc' as const }];
    let activeAttempts = await tx.attempt.findMany({
      where: activeWhere,
      include: attemptInclude,
      orderBy: activeOrder,
    });
    const activeNow = new Date();

    // Submits lock attempt rows rather than sittings. Lock every active row and
    // re-read it before closure/resume decisions so a concurrent final submit
    // cannot leave this transaction returning a stale active paper.
    for (let index = 0; index < activeAttempts.length; index += 1) {
      const attemptId = activeAttempts[index].id;
      await tx.$queryRaw`SELECT id FROM attempts WHERE id = ${attemptId} FOR UPDATE`;
      const locked = await tx.attempt.findUnique({ where: { id: attemptId }, include: attemptInclude });
      if (locked) activeAttempts[index] = locked;
    }

    // Reconcile every active row for this identity across the exam. This covers
    // expired timers, the exam-wide public close, manual sitting closure, and a
    // persisted focus-limit strike before deciding whether to resume or retake.
    for (const candidate of activeAttempts) {
      const policy = infractionPolicy(candidate.sitting.exam);
      const closure = attemptClosureReason(candidate, candidate.sitting, policy, activeNow);
      if (!closure) continue;
      try {
        await scoreAttempt(tx, candidate.id, {
          auto: true,
          endedReason: closure,
          policy,
        });
      } catch (error) {
        await handleClosedAttemptError(error, tx, candidate.id);
      }
    }

    activeAttempts = await tx.attempt.findMany({
      where: activeWhere,
      include: attemptInclude,
      orderBy: activeOrder,
    });
    const active = activeAttempts.find((candidate) =>
      attemptClosureReason(
        candidate,
        candidate.sitting,
        infractionPolicy(candidate.sitting.exam),
        new Date(),
      ) === null,
    );
    if (active) {
      return { attempt: active, totalMarks: Number(active.totalMarks), resumed: true };
    }

    const attempts = await tx.attempt.findMany({
      where: examAttemptsWhere,
      orderBy: activeOrder,
      select: {
        id: true,
        status: true,
        attemptNo: true,
        retakeGrantedAt: true,
        tabSwitchCount: true,
      },
    });
    const startedAttempts = attempts.filter((attempt) => attempt.status !== 'NOT_STARTED');
    const latest = startedAttempts[0];
    if (latest && !isCompletedAttemptStatus(latest.status)) {
      throw Errors.conflict('ATTEMPT_NOT_ACTIVE', 'This attempt is no longer active.');
    }
    if (latest) {
      const currentExam = current.exam;
      const access = resolveAttemptAccess(
        latest,
        resolveRetakePolicy(currentExam.settings),
        infractionPolicy(currentExam),
        startedAttempts.length,
      );
      if (!access.allowed) {
        if (access.reason === 'FOCUS_LOSS_RETAKE_REQUIRED') {
          throw Errors.conflict(
            'FOCUS_LOSS_RETAKE_REQUIRED',
            'The focus-loss limit was reached. Contact the administrator for a retake.',
          );
        }
        if (access.reason === 'MAX_ATTEMPTS') {
          throw Errors.conflict('MAX_ATTEMPTS', `This exam allows ${resolveRetakePolicy(currentExam.settings).maxAttempts} attempt(s).`);
        }
        throw Errors.conflict('ALREADY_TAKEN', 'This email has already taken this exam.');
      }
    }

    // An active attempt in another sitting may have been resumed above. If we
    // are creating a new attempt, the selected sitting and exam must still be
    // open at the committed, locked state.
    const currentNow = new Date();
    const currentClose = sittingCloseForAttempt(current);
    if (current.status !== 'OPEN' && current.status !== 'SCHEDULED') {
      throw Errors.conflict('EXAM_CLOSED', 'This examination has closed.');
    }
    if (current.startsAt > currentNow) {
      throw Errors.conflict('EXAM_NOT_OPEN', 'This examination has not opened yet.', {
        opensAt: current.startsAt,
      });
    }
    if (isSittingPastClose(currentClose, currentNow)) {
      throw Errors.conflict('EXAM_CLOSED', 'This examination has closed.', {
        closesAt: currentClose,
      });
    }
    if (current.exam.status !== 'APPROVED' && current.exam.status !== 'LOCKED') {
      throw Errors.conflict('EXAM_NOT_SCHEDULED', 'This examination is not available.');
    }
    if (current.exam.publicOpensAt) {
      const buffered = new Date(current.exam.publicOpensAt.getTime() - 15 * 60_000);
      if (currentNow < buffered) {
        throw Errors.conflict('EXAM_NOT_OPEN', 'This examination has not opened yet.', {
          opensAt: current.exam.publicOpensAt,
        });
      }
    }

    const previousAttempt = await tx.attempt.findFirst({
      where: { sittingId, OR: identity, status: { not: 'NOT_STARTED' } },
      select: { attemptNo: true },
      orderBy: { attemptNo: 'desc' },
    });
    const nextAttemptNo = (previousAttempt?.attemptNo ?? 0) + 1;
    const placeholder = await tx.attempt.findFirst({
      where: { sittingId, OR: identity, attemptNo: nextAttemptNo, status: 'NOT_STARTED' },
      select: { id: true, _count: { select: { questions: true, answers: true, results: true } } },
    });
    if (placeholder && Object.values(placeholder._count).some((count) => count > 0)) {
      throw Errors.conflict(
        'INVALID_NOT_STARTED_ATTEMPT',
        'A not-started row already contains exam data. Contact an administrator before starting.',
      );
    }

    const deadlineAt = attemptDeadline(
      currentNow,
      current.durationMin ?? current.exam.durationMin ?? 60,
      currentClose,
    );
    const questionData = planned.map((question, position) => ({
      position,
      questionVersionId: question.versionId,
      sectionId: question.sectionId,
      weightedMarks: new Prisma.Decimal(question.marks),
      optionOrder: question.optionOrder,
    }));
    const attemptValues = {
      attemptNo: nextAttemptNo,
      status: 'IN_PROGRESS' as const,
      startedAt: currentNow,
      deadlineAt,
      questionCount: planned.length,
      totalMarks: new Prisma.Decimal(totalMarks),
      ipStart: null,
      guestEmail,
    };

    let created;
    if (placeholder) {
      await tx.attempt.update({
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
      });
      await tx.attemptQuestion.createMany({
        data: questionData.map((question) => ({ ...question, attemptId: placeholder.id })),
      });
      created = await tx.attempt.findUnique({ where: { id: placeholder.id }, include: attemptInclude });
      if (!created) throw Errors.notFound('Attempt');
    } else {
      created = await tx.attempt.create({
        data: {
          ...attemptValues,
          sittingId,
          studentId,
          questions: { create: questionData },
        },
        include: attemptInclude,
      });
    }

    return { attempt: created, totalMarks, resumed: false };
  }, { timeout: 30000, maxWait: 10000 });

  return result;
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// --- Start / resume ---
export const startPublicAttempt = async (req: Request, res: Response) => {
  const slug = String(req.params.slug ?? '');
  const body = startSchema.parse(req.body);
  const exam = await findPublicExam(slug);

  if (exam.status !== 'APPROVED' && exam.status !== 'LOCKED') {
    throw Errors.conflict('EXAM_NOT_SCHEDULED', 'This examination has not been scheduled by an Administrator yet. Please check back later.');
  }

  const state = windowState(exam);
  if (state === 'NOT_OPEN') {
    throw Errors.conflict('EXAM_NOT_OPEN', 'This exam has not opened yet.', {
      opensAt: exam.publicOpensAt,
    });
  }
  if (state === 'CLOSED') {
    throw Errors.conflict('EXAM_CLOSED', 'This exam has closed.', { closesAt: exam.publicClosesAt });
  }

  if (!body.accessCode || !body.accessCode.trim()) {
    throw Errors.badRequest('ACCESS_CODE_REQUIRED', 'Access code is required to begin this examination.');
  }

  let codeValid = false;
  const inputCode = body.accessCode.trim().toUpperCase();
  const plainCode = ((settingsOf(exam) as any).accessCode as string | undefined)?.trim().toUpperCase();

  if (plainCode && inputCode === plainCode) {
    codeValid = true;
  }
  if (!codeValid && exam.publicAccessCodeHash) {
    try {
      codeValid = await bcrypt.compare(body.accessCode.trim(), exam.publicAccessCodeHash);
    } catch {}
  }
  if (!codeValid && exam.sittings) {
    for (const sit of exam.sittings) {
      if (sit.accessCodeHash) {
        try {
          if (await bcrypt.compare(body.accessCode.trim(), sit.accessCodeHash) || await bcrypt.compare(inputCode, sit.accessCodeHash)) {
            codeValid = true;
            break;
          }
        } catch {}
      }
    }
  }
  if (!codeValid) {
    // Check if code was sent in any sitting notification
    for (const sit of exam.sittings || []) {
      try {
        const notif = await prisma.notification.findFirst({
          where: { meta: { path: ['sittingId'], equals: sit.id } },
          orderBy: { createdAt: 'desc' },
        });
        const notifCode = ((notif?.meta as any)?.accessCode as string | undefined)?.trim().toUpperCase();
        if (notifCode && notifCode === inputCode) {
          codeValid = true;
          break;
        }
      } catch {}
    }
  }
  if (!codeValid) {
    throw Errors.badRequest('INVALID_ACCESS_CODE', 'Invalid access code. Please obtain the correct code from the examiner or administrator.');
  }

  const email = body.email?.toLowerCase();
  // Serialize first-time guest recovery and hidden-sitting selection. The
  // attempt itself is created later under sitting -> exam row locks.
  const { guest, sitting } = await prisma.$transaction(async (tx) => {
    if (email) {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(731942, hashtext(${email}))`;
    }
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(731943, hashtext(${exam.id}))`;
    const guest = await resolveGuest(body.name, email, tx);
    const sitting = await resumeOrCreateSitting(exam, tx);
    return { guest, sitting };
  }, { timeout: 30000, maxWait: 10000 });
  const sittingNow = new Date();
  if (sitting.startsAt > sittingNow) {
    throw Errors.conflict('EXAM_NOT_OPEN', 'This examination has not opened yet.', {
      opensAt: sitting.startsAt,
    });
  }
  const sittingClose = sittingCloseForAttempt({ ...sitting, exam });
  if (isSittingPastClose(sittingClose, sittingNow)) {
    throw Errors.conflict('EXAM_CLOSED', 'This examination has closed.', {
      closesAt: sittingClose,
    });
  }

  const { attempt, resumed } = await createAttempt(exam, sitting, guest.id, email ?? null);
  const token = signAttemptToken(attempt.id, attempt.studentId, tokenTtl(attempt));

  res.status(resumed ? 200 : 201).json({ data: attemptResponse(attempt, token) });
};

async function resolveGuest(name: string, email?: string, client: PublicDbClient = prisma) {
  if (email) {
    // A guest whose email conflicts with a real account is stored with a null
    // user email. Recover that guest through the email saved on the attempt.
    const previousAttempt = await client.attempt.findFirst({
      where: { guestEmail: email },
      orderBy: { createdAt: 'desc' },
      select: { studentId: true },
    });
    if (previousAttempt) {
      const previousGuest = await client.user.findFirst({
        where: { id: previousAttempt.studentId, isGuest: true },
        select: { id: true, names: true },
      });
      if (previousGuest) return previousGuest;
    }

    const existing = await client.user.findFirst({
      where: { email, isGuest: true },
      select: { id: true, names: true },
    });
    if (existing) return existing;
  }

  // Never attach a guest attempt to a staff/student account that happens to
  // share the email; use a separate guest row and leave email null.
  const emailOwner = email
    ? await client.user.findFirst({ where: { email }, select: { id: true } })
    : null;

  return client.user.create({
    data: {
      names: name,
      email: emailOwner ? null : (email ?? null),
      status: 'ACTIVE',
      isGuest: true,
    },
    select: { id: true, names: true },
  });
}

// --- Read an attempt ---
export const getPublicAttempt = async (req: Request, res: Response) => {
  const attempt = await authorisedAttempt(req);
  const token = signAttemptToken(attempt.id, attempt.studentId, tokenTtl(attempt));

  if (isActiveAttemptStatus(attempt.status)) {
    const policy = infractionPolicy(attempt.sitting.exam);
    const closure = attemptClosureReason(attempt, attempt.sitting, policy, new Date());
    if (closure) {
      let summary: ScoreSummary | null = null;
      try {
        summary = await prisma.$transaction((tx) =>
          scoreAttempt(tx, attempt.id, {
            auto: true,
            endedReason: closure,
            policy,
          }),
        );
      } catch (error) {
        // A concurrent submit may have committed first. The fresh row and its
        // current result are authoritative in that case.
        await handleClosedAttemptError(error, prisma, attempt.id);
      }
      const fresh = await loadAttempt(attempt.id);
      const effectiveSummary = summary ?? scoreSummaryFromResult(fresh);
      return res.json({
        data: {
          ...attemptResponse(fresh, token),
          ...(effectiveSummary ? { score: visibleScore(fresh, effectiveSummary) } : {}),
        },
      });
    }
  }

  res.json({ data: attemptResponse(attempt, token) });
};

// --- Save one answer ---
export const savePublicAnswer = async (req: Request, res: Response) => {
  const attempt = await authorisedAttempt(req);
  const body = answerSchema.parse(req.body);

  if (!isActiveAttemptStatus(attempt.status)) {
    throw Errors.conflict('ATTEMPT_CLOSED', 'This attempt has already been submitted.');
  }
  const policy = infractionPolicy(attempt.sitting.exam);
  const closure = attemptClosureReason(attempt, attempt.sitting, policy, new Date());
  if (closure) {
    try {
      await prisma.$transaction((tx) =>
        scoreAttempt(tx, attempt.id, {
          auto: true,
          endedReason: closure,
          policy,
        }),
      );
    } catch (error) {
      await handleClosedAttemptError(error, prisma, attempt.id);
    }
    throw Errors.conflict(
      closure === 'EXPIRED' ? 'ATTEMPT_EXPIRED' : 'ATTEMPT_CLOSED',
      closure === 'EXPIRED'
        ? 'Time is up. Your answers were submitted.'
        : 'This attempt was automatically submitted because its window or focus-loss limit ended.',
    );
  }

  const question = attempt.questions.find(
    (item) => item.questionVersionId === body.questionVersionId,
  );
  if (!question) throw Errors.badRequest('UNKNOWN_QUESTION', 'That question is not part of this attempt.');

  let positions = [...new Set(body.positions)];
  if (question.optionOrder && question.optionOrder.length > 0) {
    const validPositions = new Set(question.optionOrder);
    positions = positions.filter((position) => validPositions.has(position));
  }

  const value: Prisma.InputJsonValue = { selected: positions } as Prisma.InputJsonValue;

  const outcome = await prisma.$transaction(async (tx) => {
    // Lock the attempt before reading its state. Scoring uses the same row lock
    // through its conditional status claim, so the two paths cannot interleave.
    await tx.$queryRaw`SELECT id FROM attempts WHERE id = ${attempt.id} FOR UPDATE`;
    const current = await tx.attempt.findUnique({
      where: { id: attempt.id },
      select: {
        lastSyncSeq: true,
        status: true,
        deadlineAt: true,
        tabSwitchCount: true,
        sitting: {
          select: {
            status: true,
            endsAt: true,
            isPublic: true,
            exam: { select: { publicClosesAt: true, audience: true } },
          },
        },
      },
    });
    if (!current) throw Errors.notFound('Attempt');
    if (!isActiveAttemptStatus(current.status)) {
      throw Errors.conflict('ATTEMPT_CLOSED', 'This attempt has already been submitted.');
    }

    const currentNow = new Date();
    const currentClosure = attemptClosureReason(current, current.sitting, policy, currentNow);
    if (currentClosure) {
      await scoreAttempt(tx, attempt.id, {
        auto: true,
        endedReason: currentClosure,
        policy,
      });
      return { closed: currentClosure, saved: null };
    }

    const clientSeq = (current.lastSyncSeq ?? BigInt(0)) + BigInt(1);
    const answer = await tx.answer.upsert({
      where: {
        attemptId_questionVersionId: {
          attemptId: attempt.id,
          questionVersionId: body.questionVersionId,
        },
      },
      update: {
        value,
        ...(body.flagged !== undefined ? { flagged: body.flagged } : {}),
        clientSeq,
        answeredAt: currentNow,
      },
      create: {
        attemptId: attempt.id,
        questionVersionId: body.questionVersionId,
        value,
        flagged: body.flagged ?? false,
        clientSeq,
        answeredAt: currentNow,
      },
    });

    await tx.answerEvent.create({
      data: {
        attemptId: attempt.id,
        questionVersionId: body.questionVersionId,
        value,
        clientSeq,
        clientTs: currentNow,
      },
    });

    await tx.attempt.update({
      where: { id: attempt.id },
      data: { lastSyncSeq: clientSeq, version: { increment: 1 } },
    });

    return { closed: null, saved: answer };
  }, { timeout: 30000, maxWait: 10000 });

  if (outcome.closed) {
    throw Errors.conflict(
      outcome.closed === 'EXPIRED' ? 'ATTEMPT_EXPIRED' : 'ATTEMPT_CLOSED',
      outcome.closed === 'EXPIRED'
        ? 'Time is up. Your answers were submitted.'
        : 'This attempt was automatically submitted because its window or focus-loss limit ended.',
    );
  }
  const saved = outcome.saved;
  if (!saved) throw Errors.conflict('ATTEMPT_CLOSED', 'This attempt has already been submitted.');

  res.json({
    data: {
      questionVersionId: saved.questionVersionId,
      positions,
      flagged: saved.flagged,
      clientSeq: Number(saved.clientSeq),
      savedAt: saved.answeredAt,
    },
  });
};

// --- Submit ---
const publicSubmitSchema = z.object({
  autoSubmitted: z.boolean().optional(),
}).passthrough();

export const submitPublicAttempt = async (req: Request, res: Response) => {
  const attempt = await authorisedAttempt(req);
  const body = publicSubmitSchema.parse(req.body || {});

  if (attempt.status !== 'IN_PROGRESS' && attempt.status !== 'PAUSED') {
    const current = attempt.results[0];
    const reveal = boolSetting(settingsOf(attempt.sitting.exam), 'showResults', true);
    return res.json({
      data: {
        attemptId: attempt.id,
        submitted: true,
        alreadySubmitted: true,
        ...(current && reveal
          ? {
              rawScore: Number(current.rawScore),
              maxScore: Number(current.maxScore),
              percent: Number(current.percent),
              grade: current.grade,
            }
          : { showResults: reveal }),
      },
    });
  }

  const policy = infractionPolicy(attempt.sitting.exam);
  const closure = attemptClosureReason(attempt, attempt.sitting, policy, new Date());
  const summary = await prisma.$transaction(
    (tx) =>
      scoreAttempt(tx, attempt.id, {
        auto: closure !== null || body.autoSubmitted === true,
        endedReason: closure ?? (body.autoSubmitted ? 'AUTO_SUBMIT' : 'STUDENT_SUBMIT'),
        policy,
      }),
    { timeout: 30000, maxWait: 10000 },
  );

  const fresh = await loadAttempt(attempt.id);
  res.json({
    data: {
      attemptId: attempt.id,
      submitted: true,
      autoSubmitted: fresh.status === 'AUTO_SUBMITTED',
      ...visibleScore(fresh, summary),
    },
  });
};

export const getPublicAttemptResult = async (req: Request, res: Response) => {
  const id = uuidParam(req, 'id');
  const attempt = await prisma.attempt.findUnique({
    where: { id },
    include: {
      sitting: {
        include: {
          exam: true,
        },
      },
      results: true,
      student: {
        select: {
          names: true,
          email: true,
        },
      },
    },
  });
  if (!attempt) throw Errors.notFound('Attempt');

  const current = attempt.results[0];
  const candidateName = attempt.student?.names || attempt.guestEmail || 'Public Candidate';

  return res.json({
    data: {
      attemptId: attempt.id,
      status: attempt.status,
      candidateName,
      examTitle: attempt.sitting.exam.title,
      submittedAt: attempt.submittedAt,
      rawScore: current ? Number(current.rawScore) : null,
      maxScore: current ? Number(current.maxScore) : null,
      percent: current ? Number(current.percent) : null,
      grade: current?.grade ?? null,
      passed: current && attempt.sitting.exam.passMark != null
        ? Number(current.percent) >= Number(attempt.sitting.exam.passMark)
        : null,
    },
  });
};

function scoreSummaryFromResult(attempt: AttemptWithPaper): ScoreSummary | null {
  const current = attempt.results[0];
  if (!current) return null;
  const percent = Number(current.percent);
  const passMark = attempt.sitting.exam.passMark != null
    ? Number(attempt.sitting.exam.passMark)
    : 50;
  return {
    rawScore: Number(current.rawScore),
    maxScore: Number(current.maxScore),
    percent,
    grade: current.grade,
    gradeLabel: null,
    passed: percent >= passMark,
  };
}

/** Public exams always show their results immediately after submission. */
function visibleScore(attempt: AttemptWithPaper, summary: Awaited<ReturnType<typeof scoreAttempt>>) {
  return {
    showResults: true as const,
    rawScore: summary.rawScore,
    maxScore: summary.maxScore,
    percent: summary.percent,
    grade: summary.grade,
    gradeLabel: summary.gradeLabel,
    passed: summary.passed,
  };
}

const lastPublicHeartbeatDbWrite = new Map<string, number>();

export const recordPublicHeartbeat = async (req: Request, res: Response) => {
  let attempt = await authorisedAttempt(req);
  const now = new Date();
  const policy = infractionPolicy(attempt.sitting.exam);
  const closure = attemptClosureReason(attempt, attempt.sitting, policy, now);
  if (closure) {
    try {
      await prisma.$transaction((tx) =>
        scoreAttempt(tx, attempt.id, {
          auto: true,
          endedReason: closure,
          policy,
        }),
      );
    } catch (error) {
      // Another request may have ended the attempt without a result (for
      // example, an invigilator ended it). The fresh row is authoritative.
      await handleClosedAttemptError(error, prisma, attempt.id);
    }
    attempt = await loadAttempt(attempt.id);
  }
  let status = attempt.status;
  const lastWrite = lastPublicHeartbeatDbWrite.get(attempt.id) || 0;

  if (isActiveAttemptStatus(status) && now.getTime() - lastWrite >= 15_000) {
    lastPublicHeartbeatDbWrite.set(attempt.id, now.getTime());
    const eventResult = await recordAttemptClientEvent(
      attempt.id,
      'HEARTBEAT',
      (req.body && typeof req.body === 'object' && req.body.meta) ? req.body.meta : null,
      policy,
    ).catch(() => null);
    if (eventResult) status = eventResult.status;
    else if (lastPublicHeartbeatDbWrite.get(attempt.id) === now.getTime()) {
      lastPublicHeartbeatDbWrite.delete(attempt.id);
    }
  }

  const latestMessage = await prisma.intervention.findFirst({
    where: { attemptId: attempt.id, action: 'MESSAGE' },
    orderBy: { createdAt: 'desc' },
  });

  res.json({
    data: {
      status,
    deadlineAt: effectiveAttemptDeadline(attempt.deadlineAt, sittingCloseForAttempt(attempt.sitting)),
    extraMinutes: attempt.extraMinutes,
    remainingSec: isActiveAttemptStatus(status) ? remainingSec(attempt) : 0,
      isPaused: status === 'PAUSED',
      tabSwitchCount: attempt.tabSwitchCount,
      tabSwitchLimit: policy.tabSwitchLimit,
      message: latestMessage
        ? {
            id: latestMessage.id,
            text: (latestMessage.params as any)?.message || latestMessage.reason,
            sentAt: latestMessage.createdAt,
          }
        : null,
    },
  });
};

const publicEventSchema = z.object({
  type: z.string().trim().min(1).max(64),
  count: z.number().int().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

export const recordPublicEvent = async (req: Request, res: Response) => {
  const attempt = await authorisedAttempt(req);
  const body = publicEventSchema.parse(req.body);
  const eventType = body.type;
  const policy = infractionPolicy(attempt.sitting.exam);

  if (eventType === 'TAB_SWITCH') {
    const result = await recordTabSwitchViolation(attempt.id, policy);
    return res.json({
      data: {
        recorded: result.recorded,
        tabSwitchCount: result.tabSwitchCount,
        tabSwitchLimit: result.tabSwitchLimit,
        status: result.status,
        autoSubmitted: result.autoSubmitted,
      },
    });
  }

  const result = await recordAttemptClientEvent(
    attempt.id,
    eventType,
    (body.payload || (body.count !== undefined ? { count: body.count } : null)) as Prisma.InputJsonValue,
    policy,
  );
  res.json({
    data: {
      recorded: result.recorded,
      status: result.status,
      autoSubmitted: result.autoSubmitted,
    },
  });
};

export const recordPublicFlag = async (req: Request, res: Response) => {
  const attempt = await authorisedAttempt(req);

  // If question review flag from candidate UI. Use the same attempt row lock
  // as autosave so this cannot create or update an answer after submission.
  if (req.body?.questionVersionId) {
    const questionVersionId = String(req.body.questionVersionId);
    if (!attempt.questions.some((question) => question.questionVersionId === questionVersionId)) {
      throw Errors.badRequest('UNKNOWN_QUESTION', 'That question is not part of this attempt.');
    }
    const flagged = Boolean(req.body.flagged);
    const policy = infractionPolicy(attempt.sitting.exam);
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM attempts WHERE id = ${attempt.id} FOR UPDATE`;
      const current = await tx.attempt.findUnique({
        where: { id: attempt.id },
        select: {
          status: true,
          deadlineAt: true,
          tabSwitchCount: true,
          sitting: {
            select: {
              status: true,
              endsAt: true,
              isPublic: true,
              exam: { select: { publicClosesAt: true, audience: true } },
            },
          },
        },
      });
      if (!current) throw Errors.notFound('Attempt');
      if (!isActiveAttemptStatus(current.status)) {
        throw Errors.conflict('ATTEMPT_CLOSED', 'This attempt has already been submitted.');
      }
      const closure = attemptClosureReason(current, current.sitting, policy, new Date());
      if (closure) {
        await scoreAttempt(tx, attempt.id, { auto: true, endedReason: closure, policy });
        return { closed: closure };
      }
      await tx.answer.upsert({
        where: { attemptId_questionVersionId: { attemptId: attempt.id, questionVersionId } },
        create: {
          attemptId: attempt.id,
          questionVersionId,
          value: { selected: [] } as Prisma.InputJsonValue,
          flagged,
          clientSeq: BigInt(0),
          answeredAt: new Date(),
        },
        update: { flagged },
      });
      return { closed: null };
    }, { timeout: 30000, maxWait: 10000 });
    if (outcome.closed) {
      throw Errors.conflict('ATTEMPT_CLOSED', 'This attempt was automatically submitted.');
    }
    return res.json({ data: { recorded: true } });
  }

  const type = String(req.body?.reason || req.body?.type || 'TAB_SWITCH');
  if (type === 'TAB_SWITCH') {
    const result = await recordTabSwitchViolation(attempt.id, infractionPolicy(attempt.sitting.exam));
    return res.json({
      data: {
        recorded: result.recorded,
        tabSwitchCount: result.tabSwitchCount,
        tabSwitchLimit: result.tabSwitchLimit,
        status: result.status,
        autoSubmitted: result.autoSubmitted,
      },
    });
  }
  const count = typeof req.body?.count === 'number' ? req.body.count : 1;
  const now = new Date();
  const severity = count >= 2 ? 'HIGH' : 'WARNING';
  const result = await recordAttemptClientEvent(
    attempt.id,
    type,
    { count, ...req.body } as Prisma.InputJsonValue,
    infractionPolicy(attempt.sitting.exam),
    {
      ruleKey: type,
      severity,
      details: { switchCount: count, clientTs: now.toISOString() },
    },
  );

  if (result.recorded) {
    void publishRealtimeEvent({
      event: 'attempt.flagged',
      target: { rooms: [`sitting:${attempt.sittingId}`] },
      data: {
        sittingId: attempt.sittingId,
        attemptId: attempt.id,
        studentId: attempt.studentId,
        ruleKey: type,
        severity,
        details: { switchCount: count },
      },
    });
  }

  res.json({
    data: {
      recorded: result.recorded,
      status: result.status,
      autoSubmitted: result.autoSubmitted,
    },
  });
};
