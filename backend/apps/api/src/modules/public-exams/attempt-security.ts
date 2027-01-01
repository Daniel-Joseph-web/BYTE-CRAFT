import { Prisma } from '@bytecraft/db';
import { prisma } from '../../lib/prisma';
import { Errors } from '../../lib/errors';
import { getGroup } from '../../lib/settings';
import {
  attemptClosureReason,
  isActiveAttemptStatus,
  resolveInfractionPolicy,
} from '../../lib/exam-policy';
import { publishRealtimeEvent } from '../../lib/realtime';
import { scoreAttempt, handleClosedAttemptError } from './scoring';

export type InfractionPolicy = {
  antiCheatEnabled: boolean;
  tabSwitchLimit: number;
};

export type TabSwitchRecord = {
  attemptId: string;
  sittingId: string;
  studentId: string;
  tabSwitchCount: number;
  tabSwitchLimit: number;
  status: string;
  autoSubmitted: boolean;
  recorded: boolean;
};

const sittingWindowSelect = {
  status: true,
  endsAt: true,
  isPublic: true,
  exam: { select: { publicClosesAt: true, audience: true, settings: true } },
} as const;

/**
 * Record a focus-loss event using the server as the source of truth.
 *
 * The browser count is deliberately not accepted here: reloading, opening a
 * second tab, or replaying an old request cannot reset or inflate the strike
 * count. A conditional increment claims at most one strike, and the event,
 * flag, and automatic scoring at the limit share one transaction.
 */
export async function recordTabSwitchViolation(
  attemptId: string,
  policy?: InfractionPolicy,
): Promise<TabSwitchRecord> {
  const examSettings = policy ? null : await getGroup('exam');

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM attempts WHERE id = ${attemptId} FOR UPDATE`;
    const attempt = await tx.attempt.findUnique({
      where: { id: attemptId },
      select: {
        id: true,
        sittingId: true,
        studentId: true,
        status: true,
        tabSwitchCount: true,
        deadlineAt: true,
        sitting: { select: sittingWindowSelect },
      },
    });
    if (!attempt) throw Errors.notFound('Attempt');
    const resolvedPolicy = policy ?? resolveInfractionPolicy(
      attempt.sitting.exam.settings,
      examSettings ?? {},
    );

    const base = {
      attemptId: attempt.id,
      sittingId: attempt.sittingId,
      studentId: attempt.studentId,
      tabSwitchLimit: resolvedPolicy.tabSwitchLimit,
    };
    const freshResult = async (recorded: boolean) => {
      const fresh = await tx.attempt.findUnique({
        where: { id: attempt.id },
        select: { status: true, tabSwitchCount: true },
      });
      const status = fresh?.status ?? attempt.status;
      return {
        ...base,
        tabSwitchCount: fresh?.tabSwitchCount ?? attempt.tabSwitchCount,
        status,
        autoSubmitted: status === 'AUTO_SUBMITTED',
        recorded,
      };
    };

    // A late event must not reopen or extend an expired/closed attempt. The
    // shared closure rule also includes the exam-wide public closing window.
    const closure = attemptClosureReason(attempt, attempt.sitting, resolvedPolicy, new Date());
    if (closure) {
      try {
        await scoreAttempt(tx, attempt.id, {
          auto: true,
          endedReason: closure,
          policy: resolvedPolicy,
        });
      } catch (error) {
        await handleClosedAttemptError(error, tx, attempt.id);
      }
      return freshResult(false);
    }

    if (!isActiveAttemptStatus(attempt.status) || !resolvedPolicy.antiCheatEnabled) {
      return freshResult(false);
    }

    // The predicate makes the increment atomic across concurrent requests. A
    // request that loses the race sees the committed count or closed status.
    const claimed = await tx.attempt.updateMany({
      where: {
        id: attempt.id,
        status: { in: ['IN_PROGRESS', 'PAUSED'] },
        tabSwitchCount: { lt: resolvedPolicy.tabSwitchLimit },
      },
      data: { tabSwitchCount: { increment: 1 } },
    });
    const current = await tx.attempt.findUnique({
      where: { id: attempt.id },
      select: {
        status: true,
        tabSwitchCount: true,
        deadlineAt: true,
        sitting: { select: sittingWindowSelect },
      },
    });
    if (!current) throw Errors.notFound('Attempt');

    const recorded = claimed.count === 1;
    const currentTime = new Date();
    if (recorded) {
      await tx.attemptEvent.create({
        data: {
          attemptId: attempt.id,
          type: 'TAB_SWITCH',
          clientTs: currentTime,
          receivedAt: currentTime,
          payload: { count: current.tabSwitchCount, source: 'SERVER' },
        },
      });
      await tx.flag.create({
        data: {
          attemptId: attempt.id,
          ruleKey: 'TAB_SWITCH',
          severity: current.tabSwitchCount >= 2 ? 'HIGH' : 'WARNING',
          details: {
            switchCount: current.tabSwitchCount,
            clientTs: currentTime.toISOString(),
            source: 'SERVER',
          },
        },
      });
    }

    // Re-check after the increment: the deadline may have passed while this
    // request was waiting, and the limit may have just been reached.
    const finalClosure = attemptClosureReason(current, current.sitting, resolvedPolicy, currentTime);
    if (finalClosure) {
      try {
        await scoreAttempt(tx, attempt.id, {
          auto: true,
          endedReason: finalClosure,
          policy: resolvedPolicy,
        });
      } catch (error) {
        await handleClosedAttemptError(error, tx, attempt.id);
      }
    }

    return freshResult(recorded);
  }, { timeout: 30000, maxWait: 10000 });

  if (result.recorded) {
    void publishRealtimeEvent({
      event: 'attempt.flagged',
      target: { rooms: [`sitting:${result.sittingId}`] },
      data: {
        sittingId: result.sittingId,
        attemptId: result.attemptId,
        studentId: result.studentId,
        ruleKey: 'TAB_SWITCH',
        severity: result.tabSwitchCount >= 2 ? 'HIGH' : 'WARNING',
        switchCount: result.tabSwitchCount,
        autoSubmitted: result.autoSubmitted,
        status: result.status,
      },
    });
  }

  return result;
}

export type ClientEventRecord = {
  recorded: boolean;
  status: string;
  tabSwitchCount: number;
  autoSubmitted: boolean;
  closure: 'EXPIRED' | 'AUTO_SUBMIT' | null;
};

/**
 * Persist a non-focus client event (or its associated flag) only while the
 * locked attempt is still active. Expiry/focus closure is scored in the same
 * transaction, so a late event cannot race a submit and write afterward.
 */
export async function recordAttemptClientEvent(
  attemptId: string,
  type: string,
  payload: Prisma.InputJsonValue | null,
  policy?: InfractionPolicy,
  flag?: {
    ruleKey: string;
    severity: 'WARNING' | 'HIGH';
    details: Prisma.InputJsonValue;
  },
): Promise<ClientEventRecord> {
  const examSettings = policy ? null : await getGroup('exam');

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM attempts WHERE id = ${attemptId} FOR UPDATE`;
    const attempt = await tx.attempt.findUnique({
      where: { id: attemptId },
      select: {
        id: true,
        status: true,
        tabSwitchCount: true,
        deadlineAt: true,
        sitting: { select: sittingWindowSelect },
      },
    });
    if (!attempt) throw Errors.notFound('Attempt');
    const resolvedPolicy = policy ?? resolveInfractionPolicy(
      attempt.sitting.exam.settings,
      examSettings ?? {},
    );

    const fresh = async (recorded: boolean, closure: 'EXPIRED' | 'AUTO_SUBMIT' | null = null) => {
      const current = await tx.attempt.findUnique({
        where: { id: attemptId },
        select: { status: true, tabSwitchCount: true },
      });
      const status = current?.status ?? attempt.status;
      return {
        recorded,
        status,
        tabSwitchCount: current?.tabSwitchCount ?? attempt.tabSwitchCount,
        autoSubmitted: status === 'AUTO_SUBMITTED',
        closure,
      };
    };

    if (!isActiveAttemptStatus(attempt.status)) return fresh(false);
    const closure = attemptClosureReason(attempt, attempt.sitting, resolvedPolicy, new Date());
    if (closure) {
      try {
        await scoreAttempt(tx, attempt.id, {
          auto: true,
          endedReason: closure,
          policy: resolvedPolicy,
        });
      } catch (error) {
        await handleClosedAttemptError(error, tx, attempt.id);
      }
      return fresh(false, closure);
    }

    const now = new Date();
    await tx.attemptEvent.create({
      data: {
        attemptId,
        type,
        clientTs: now,
        receivedAt: now,
        payload,
      },
    });
    if (flag) {
      await tx.flag.create({
        data: {
          attemptId,
          ruleKey: flag.ruleKey,
          severity: flag.severity,
          details: flag.details,
        },
      });
    }
    return fresh(true);
  }, { timeout: 30000, maxWait: 10000 });
}
