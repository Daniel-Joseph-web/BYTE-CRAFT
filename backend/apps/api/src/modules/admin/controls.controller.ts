import { Request, Response } from 'express';
import { Prisma } from '@bytecraft/db';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { Errors } from '../../lib/errors';
import { actorFrom, writeAudit } from '../../lib/audit';
import { uuidParam } from '../../lib/http';
import {
  attemptClosureReason,
  earlierDate,
  isCompletedAttemptStatus,
  resolveInfractionPolicy,
} from '../../lib/exam-policy';
import { getGroup } from '../../lib/settings';
import { scoreAttempt, handleClosedAttemptError } from '../public-exams/scoring';

const extendSchema = z.object({
  sittingId: z.string().uuid(),
  minutes: z.coerce.number().int().min(1).max(180),
});

const retakeSchema = z.object({
  sittingId: z.string().uuid(),
  attemptId: z.string().uuid(),
});

const resetSchema = z.object({
  sittingId: z.string().uuid(),
});

function mapSittingStatus(status: string): 'SCHEDULED' | 'LIVE' | 'ENDED' | 'DRAFT' {
  if (status === 'OPEN') return 'LIVE';
  if (status === 'SCHEDULED') return 'SCHEDULED';
  if (status === 'CLOSED' || status === 'CANCELLED') return 'ENDED';
  return 'DRAFT';
}

/**
 * GET /api/v1/admin/controls
 * Lists quiz sittings with live status, counts, and retake metadata directly from Postgres.
 */
export const listQuizControls = async (_req: Request, res: Response) => {
  const sittings = await prisma.sitting.findMany({
    where: { status: { not: 'CANCELLED' } },
    include: {
      exam: {
        select: {
          id: true,
          title: true,
          kind: true,
          audience: true,
          settings: true,
        },
      },
      attempts: {
        where: { status: { not: 'NOT_STARTED' } },
        select: { id: true },
      },
      _count: {
        select: { students: true },
      },
    },
    orderBy: [{ startsAt: 'desc' }],
  });

  const data = sittings.map((s) => {
    const settings = (s.exam.settings ?? {}) as Record<string, unknown>;
    return {
      id: s.id,
      title: s.exam.title,
      kind: s.exam.kind,
      status: mapSittingStatus(s.status),
      startsAt: s.startsAt.toISOString(),
      endsAt: s.endsAt?.toISOString() ?? null,
      venue: s.venue ?? 'Online',
      registered: s._count.students,
      attempts: s.attempts.length,
      openForRetakes: Boolean(settings.allowRetake),
      isPublic: s.isPublic || s.exam.audience === 'PUBLIC',
    };
  });

  res.json({ data });
};

/**
 * GET /api/v1/admin/controls/:id/attempts
 * Lists all attempts in a sitting so an admin can grant a retake to any participant.
 */
export const listControlAttempts = async (req: Request, res: Response) => {
  const sittingId = uuidParam(req);

  const sitting = await prisma.sitting.findUnique({
    where: { id: sittingId },
    select: { id: true },
  });
  if (!sitting) throw Errors.notFound('Quiz window');

  const attempts = await prisma.attempt.findMany({
    where: { sittingId, status: { not: 'NOT_STARTED' } },
    select: {
      id: true,
      status: true,
      attemptNo: true,
      tabSwitchCount: true,
      retakeGrantedAt: true,
      student: { select: { id: true, names: true, email: true } },
      results: {
        where: { isCurrent: true },
        select: { percent: true },
        take: 1,
      },
    },
    orderBy: [{ attemptNo: 'desc' }],
  });

  res.json({
    data: attempts.map((a) => ({
      id: a.id,
      status: a.status,
      attemptNo: a.attemptNo,
      tabSwitchCount: a.tabSwitchCount,
      retakeGranted: Boolean(a.retakeGrantedAt),
      user: { names: a.student.names || a.student.email || 'Member' },
      score: a.results[0] ? Number(a.results[0].percent) : null,
    })),
  });
};

/**
 * POST /api/v1/admin/controls/extend
 * Adds extraMinutes/deadlineAt to active attempts. A finite closing window moves
 * with the attempt deadline; an open-ended sitting remains open-ended.
 */
export const extendQuizWindow = async (req: Request, res: Response) => {
  const body = extendSchema.parse(req.body);
  const actor = actorFrom(req, res);

  const updated = await prisma.$transaction(async (tx) => {
    // Match start/grant/schedule lock order and use fresh dates after waiting.
    await tx.$queryRaw`SELECT id FROM sittings WHERE id = ${body.sittingId} FOR UPDATE`;
    const sitting = await tx.sitting.findUnique({
      where: { id: body.sittingId },
      select: {
        id: true,
        endsAt: true,
        status: true,
        isPublic: true,
        examId: true,
        exam: { select: { audience: true, publicClosesAt: true } },
      },
    });
    if (!sitting) throw Errors.notFound('Quiz window');
    if (sitting.status === 'CANCELLED') {
      throw Errors.conflict('SITTING_CANCELLED', 'Cannot extend a cancelled quiz window.');
    }
    await tx.$queryRaw`SELECT id FROM exams WHERE id = ${sitting.examId} FOR UPDATE`;
    const exam = await tx.exam.findUnique({
      where: { id: sitting.examId },
      select: { id: true, audience: true, publicClosesAt: true },
    });
    if (!exam) throw Errors.notFound('Quiz');

    const now = Date.now();
    const deltaMs = body.minutes * 60_000;
    const extendFinite = (value: Date | null) => value
      ? new Date(Math.max(value.getTime(), now) + deltaMs)
      : null;
    const isPublic = sitting.isPublic || sitting.exam.audience === 'PUBLIC' || exam.audience === 'PUBLIC';
    // Never invent a closing date. Extend only windows that already exist.
    const newSittingEndsAt = extendFinite(sitting.endsAt);
    const newExamClosesAt = isPublic ? extendFinite(exam.publicClosesAt) : exam.publicClosesAt;
    const effectiveClose = earlierDate(newSittingEndsAt, isPublic ? newExamClosesAt : null);

    const nextSitting = await tx.sitting.update({
      where: { id: sitting.id },
      data: { endsAt: newSittingEndsAt },
      select: { id: true, endsAt: true },
    });
    if (isPublic) {
      await tx.exam.update({
        where: { id: exam.id },
        data: { publicClosesAt: newExamClosesAt },
      });
    }

    const activeAttempts = await tx.attempt.findMany({
      where: { sittingId: sitting.id, status: { in: ['IN_PROGRESS', 'PAUSED'] } },
      select: { id: true, extraMinutes: true, deadlineAt: true },
    });
    let updatedAttempts = 0;
    for (const attempt of activeAttempts) {
      const extendedDeadline = attempt.deadlineAt
        ? new Date(attempt.deadlineAt.getTime() + deltaMs)
        : null;
      const deadlineAt = extendedDeadline && effectiveClose && effectiveClose < extendedDeadline
        ? effectiveClose
        : extendedDeadline ?? effectiveClose;
      const updated = await tx.attempt.updateMany({
        where: { id: attempt.id, status: { in: ['IN_PROGRESS', 'PAUSED'] } },
        data: {
          extraMinutes: attempt.extraMinutes + body.minutes,
          deadlineAt,
        },
      });
      updatedAttempts += updated.count;
    }

    await writeAudit(tx, actor, {
      action: 'controls.extend',
      targetType: 'Sitting',
      targetId: sitting.id,
      before: { endsAt: sitting.endsAt, publicClosesAt: exam.publicClosesAt },
      after: {
        endsAt: newSittingEndsAt,
        publicClosesAt: newExamClosesAt,
        minutes: body.minutes,
        activeAttemptsUpdated: updatedAttempts,
      },
    });

    return { nextSitting, newExamClosesAt, updatedAttempts };
  }, { timeout: 30000, maxWait: 10000 });

  res.json({
    data: {
      sittingId: updated.nextSitting.id,
      endsAt: updated.nextSitting.endsAt?.toISOString() ?? null,
      publicClosesAt: updated.newExamClosesAt?.toISOString() ?? null,
      updatedAttempts: updated.updatedAttempts,
    },
  });
};

/**
 * POST /api/v1/admin/controls/retake
 * Marks the selected completed attempt as authorized for one fresh attempt in
 * a transaction, preserving its answers, result, and audit history.
 */
export const grantQuizRetake = async (req: Request, res: Response) => {
  const body = retakeSchema.parse(req.body);
  const actor = actorFrom(req, res);

  const attempt = await prisma.attempt.findFirst({
    where: { id: body.attemptId, sittingId: body.sittingId },
    select: {
      id: true,
      sittingId: true,
      studentId: true,
      status: true,
      guestEmail: true,
      retakeGrantedAt: true,
      sitting: { select: { examId: true, isPublic: true, exam: { select: { audience: true } } } },
      student: { select: { names: true, email: true } },
    },
  });
  if (!attempt) throw Errors.notFound('Attempt');
  if (attempt.status === 'NOT_STARTED') {
    throw Errors.conflict('ATTEMPT_NOT_COMPLETED', 'A not-started placeholder is not a real attempt and cannot be granted a retake.');
  }

  await prisma.$transaction(async (tx) => {
    // Serialize grants with both public exam-wide starts and internal
    // sitting-scoped starts. Keep sitting -> exam -> attempt lock order.
    await tx.$queryRaw`SELECT id FROM sittings WHERE id = ${body.sittingId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM exams WHERE id = ${attempt.sitting.examId} FOR UPDATE`;
    const isPublic = attempt.sitting.isPublic || attempt.sitting.exam.audience === 'PUBLIC';
    const latestWhere: Prisma.AttemptWhereInput = isPublic
      ? {
          sitting: { examId: attempt.sitting.examId },
          OR: [
            { studentId: attempt.studentId },
            ...(attempt.guestEmail ? [{ guestEmail: attempt.guestEmail }] : []),
          ],
          status: { not: 'NOT_STARTED' },
        }
      : {
          sittingId: body.sittingId,
          studentId: attempt.studentId,
          status: { not: 'NOT_STARTED' },
        };
    const latest = await tx.attempt.findFirst({
      where: latestWhere,
      orderBy: isPublic
        ? [{ createdAt: 'desc' }, { attemptNo: 'desc' }]
        : [{ attemptNo: 'desc' }],
      select: { id: true, status: true, retakeGrantedAt: true },
    });
    if (!latest || latest.id !== attempt.id) {
      throw Errors.conflict('RETAKE_LATEST_ONLY', 'Grant a retake from the candidate’s latest attempt.');
    }
    if (!isCompletedAttemptStatus(latest.status)) {
      throw Errors.conflict('ATTEMPT_ACTIVE', 'This attempt is still active. Use the window reset controls instead.');
    }

    await tx.attempt.update({
      where: { id: attempt.id },
      data: { retakeGrantedAt: latest.retakeGrantedAt ?? new Date() },
    });

    await writeAudit(tx, actor, {
      action: 'controls.retake',
      targetType: 'Attempt',
      targetId: attempt.id,
      before: { sittingId: body.sittingId, studentId: attempt.studentId, status: attempt.status },
      after: { retakeGranted: true, historyPreserved: true },
    });
  });

  const who = attempt.student.names || attempt.student.email || 'The member';
  res.json({
    data: {
      message: `Retake granted — ${who} can start one fresh attempt now. The previous result is preserved.`,
    },
  });
};

/**
 * POST /api/v1/admin/controls/reset
 * Unlocks device/session locks and unpauses active attempts for a quiz window.
 */
export const resetQuizWindow = async (req: Request, res: Response) => {
  const body = resetSchema.parse(req.body);
  const actor = actorFrom(req, res);

  const lockTarget = await prisma.sitting.findUnique({
    where: { id: body.sittingId },
    select: { examId: true },
  });
  if (!lockTarget) throw Errors.notFound('Quiz window');

  const count = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sittings WHERE id = ${body.sittingId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM exams WHERE id = ${lockTarget.examId} FOR UPDATE`;
    const sitting = await tx.sitting.findUnique({
      where: { id: body.sittingId },
      select: {
        id: true,
        status: true,
        endsAt: true,
        isPublic: true,
        exam: {
          select: { settings: true, publicClosesAt: true, audience: true },
        },
      },
    });
    if (!sitting) throw Errors.notFound('Quiz window');

    const examSettings = await getGroup('exam', tx);
    const policy = resolveInfractionPolicy(sitting.exam.settings, examSettings);
    const activeAttempts = await tx.attempt.findMany({
      where: { sittingId: sitting.id, status: { in: ['IN_PROGRESS', 'PAUSED'] } },
      select: { id: true, status: true, deadlineAt: true, tabSwitchCount: true },
    });
    for (const attempt of activeAttempts) {
      const closure = attemptClosureReason(attempt, sitting, policy, new Date());
      if (!closure) continue;
      try {
        await scoreAttempt(tx, attempt.id, { auto: true, endedReason: closure, policy });
      } catch (error) {
        await handleClosedAttemptError(error, tx, attempt.id);
      }
    }

    // The status predicate is intentionally re-evaluated after reconciliation:
    // expired/focus-locked rows must never be reopened by this control.
    const active = await tx.attempt.updateMany({
      where: { sittingId: sitting.id, status: { in: ['IN_PROGRESS', 'PAUSED'] } },
      data: {
        status: 'IN_PROGRESS',
        pausedAt: null,
        sessionId: null,
        deviceHash: null,
      },
    });

    await writeAudit(tx, actor, {
      action: 'controls.reset',
      targetType: 'Sitting',
      targetId: sitting.id,
      after: { resetAttempts: active.count },
    });

    return active.count;
  }, { timeout: 30000, maxWait: 10000 });

  res.json({
    data: {
      sittingId: body.sittingId,
      resetAttempts: count,
    },
  });
};
