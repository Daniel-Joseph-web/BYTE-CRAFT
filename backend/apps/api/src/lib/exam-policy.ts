export const DEFAULT_TAB_SWITCH_LIMIT = 3;

/** Keep the configured policy bounded, with three strikes as the safe default. */
export function resolveTabSwitchLimit(value: unknown): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0
    ? Math.min(parsed, 20)
    : DEFAULT_TAB_SWITCH_LIMIT;
}

/** A blank closing window does not expire a sitting. */
export function isSittingPastClose(endsAt: Date | null | undefined, now: Date): boolean {
  return Boolean(endsAt && now.getTime() >= endsAt.getTime());
}

export function isSittingClosed(status: string | null | undefined): boolean {
  return status === 'CLOSED' || status === 'CANCELLED';
}

/** Both the candidate timer and the current sitting window can end an attempt. */
export function isAttemptPastDeadline(
  deadlineAt: Date | null | undefined,
  endsAt: Date | null | undefined,
  now: Date,
): boolean {
  return Boolean((deadlineAt && now.getTime() >= deadlineAt.getTime()) || isSittingPastClose(endsAt, now));
}

/** The candidate timer is capped by a finite window, never by a blank one. */
export function attemptDeadline(startedAt: Date, durationMin: number, closesAt: Date | null | undefined): Date {
  const durationDeadline = new Date(startedAt.getTime() + durationMin * 60_000);
  return closesAt && closesAt < durationDeadline ? closesAt : durationDeadline;
}

export function earlierDate(
  left: Date | null | undefined,
  right: Date | null | undefined,
): Date | null {
  if (!left) return right ?? null;
  if (!right) return left;
  return left <= right ? left : right;
}

export type AttemptSittingWindow = {
  status?: string | null;
  endsAt: Date | null | undefined;
  isPublic?: boolean;
  exam?: {
    publicClosesAt?: Date | null;
    audience?: string | null;
  } | null;
};

/**
 * Public exams have an exam-wide outer window as well as sitting windows. The
 * earlier finite close is authoritative; a blank sitting close stays open-ended.
 */
export function sittingCloseForAttempt(sitting: AttemptSittingWindow): Date | null {
  const examClose = sitting.isPublic || sitting.exam?.audience === 'PUBLIC'
    ? sitting.exam?.publicClosesAt
    : null;
  return earlierDate(sitting.endsAt, examClose);
}

/** Use the same effective deadline for expiry checks and candidate timers. */
export function effectiveAttemptDeadline(
  deadlineAt: Date | null | undefined,
  closesAt: Date | null | undefined,
): Date | null {
  return earlierDate(deadlineAt, closesAt);
}

export function isActiveAttemptStatus(status: string): boolean {
  return status === 'IN_PROGRESS' || status === 'PAUSED';
}

export function isCompletedAttemptStatus(status: string): boolean {
  return ['SUBMITTED', 'AUTO_SUBMITTED', 'TERMINATED', 'EXPIRED'].includes(status);
}

export type InfractionPolicyLike = {
  antiCheatEnabled: boolean;
  tabSwitchLimit: number;
};

/** Normalize exam-local overrides with the installation-wide fallback. */
export function resolveInfractionPolicy(
  value: unknown,
  fallback: Partial<InfractionPolicyLike> = {},
): InfractionPolicyLike {
  const settings = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  return {
    antiCheatEnabled: typeof settings.antiCheatEnabled === 'boolean'
      ? settings.antiCheatEnabled
      : fallback.antiCheatEnabled ?? true,
    tabSwitchLimit: resolveTabSwitchLimit(
      settings.tabSwitchLimit ?? fallback.tabSwitchLimit,
    ),
  };
}

/**
 * Resolve the server-side reason an active attempt must close. Time expiry wins
 * over other reasons; manual sitting closure and a persisted focus limit both
 * force an automatic score.
 */
export function attemptClosureReason(
  attempt: { status: string; deadlineAt?: Date | null; tabSwitchCount?: number },
  sitting: AttemptSittingWindow,
  policy: InfractionPolicyLike | null,
  now: Date,
): 'EXPIRED' | 'AUTO_SUBMIT' | null {
  if (!isActiveAttemptStatus(attempt.status)) return null;
  if (isAttemptPastDeadline(attempt.deadlineAt, sittingCloseForAttempt(sitting), now)) {
    return 'EXPIRED';
  }
  if (isSittingClosed(sitting.status)) return 'AUTO_SUBMIT';
  if (policy?.antiCheatEnabled && (attempt.tabSwitchCount ?? 0) >= policy.tabSwitchLimit) {
    return 'AUTO_SUBMIT';
  }
  return null;
}

export type AttemptEndReason =
  | 'STUDENT_SUBMIT'
  | 'AUTO_SUBMIT'
  | 'EXPIRED'
  | 'INVIGILATOR_END';
export type AttemptFinalStatus = 'SUBMITTED' | 'AUTO_SUBMITTED' | 'TERMINATED';

/** Resolve one atomic score claim without allowing an admin end to hide expiry. */
export function resolveScoreFinalization(
  requested: { auto: boolean; endedReason: AttemptEndReason },
  closure: 'EXPIRED' | 'AUTO_SUBMIT' | null,
): { endedReason: AttemptEndReason; finalStatus: AttemptFinalStatus } {
  const auto = requested.auto || closure !== null;
  const endedReason = closure === 'EXPIRED' || requested.endedReason === 'EXPIRED'
    ? 'EXPIRED'
    : requested.endedReason === 'INVIGILATOR_END'
      ? requested.endedReason
      : closure ?? requested.endedReason;
  const finalStatus = endedReason === 'INVIGILATOR_END'
    ? 'TERMINATED'
    : auto || endedReason !== 'STUDENT_SUBMIT'
      ? 'AUTO_SUBMITTED'
      : 'SUBMITTED';
  return { endedReason, finalStatus };
}

export type RetakePolicy = {
  allowRetake: boolean;
  maxAttempts: number;
};

/** Resolve the per-exam attempt policy, including legacy multi-retake rows. */
export function resolveRetakePolicy(value: unknown): RetakePolicy {
  const settings = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const allowRetake = settings.allowRetake === true;
  const configured = Number(settings.maxAttempts);
  const maxAttempts = allowRetake
    ? Number.isInteger(configured) && configured >= 2
      ? Math.min(configured, 20)
      : 2
    : 1;
  return { allowRetake, maxAttempts };
}

/** A grant belongs to one completed attempt and is consumed by the next start. */
export function hasRetakeGrant(attempt: { status: string; retakeGrantedAt?: Date | null }): boolean {
  return isCompletedAttemptStatus(attempt.status) && Boolean(attempt.retakeGrantedAt);
}

export type AttemptAccessReason =
  | 'NOT_COMPLETED'
  | 'ALLOWED'
  | 'ALREADY_TAKEN'
  | 'MAX_ATTEMPTS'
  | 'FOCUS_LOSS_RETAKE_REQUIRED';

/**
 * One retake decision for dashboards and start transactions. Normal retakes use
 * the exam limit; reaching the focus-loss limit requires an explicit admin grant.
 */
export function resolveAttemptAccess(
  attempt: {
    status: string;
    attemptNo?: number;
    retakeGrantedAt?: Date | null;
    tabSwitchCount?: number;
  },
  retakePolicy: RetakePolicy,
  focusPolicy: InfractionPolicyLike,
  attemptCount = attempt.attemptNo ?? 1,
): {
  adminRetake: boolean;
  focusLossLocked: boolean;
  allowed: boolean;
  reason: AttemptAccessReason;
} {
  if (!isCompletedAttemptStatus(attempt.status)) {
    return { adminRetake: false, focusLossLocked: false, allowed: false, reason: 'NOT_COMPLETED' };
  }

  const adminRetake = hasRetakeGrant(attempt);
  const focusLossLocked = !adminRetake && focusPolicy.antiCheatEnabled &&
    (attempt.tabSwitchCount ?? 0) >= focusPolicy.tabSwitchLimit;
  const normalRetake = !focusLossLocked && retakePolicy.allowRetake && attemptCount < retakePolicy.maxAttempts;
  const allowed = adminRetake || normalRetake;

  let reason: AttemptAccessReason = 'ALLOWED';
  if (!allowed) {
    if (focusLossLocked) reason = 'FOCUS_LOSS_RETAKE_REQUIRED';
    else if (!retakePolicy.allowRetake) reason = 'ALREADY_TAKEN';
    else reason = 'MAX_ATTEMPTS';
  }

  return { adminRetake, focusLossLocked, allowed, reason };
}
