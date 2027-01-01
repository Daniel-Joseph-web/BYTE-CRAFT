import assert from 'node:assert/strict';
import {
  attemptClosureReason,
  effectiveAttemptDeadline,
  earlierDate,
  resolveAttemptAccess,
  resolveInfractionPolicy,
  resolveRetakePolicy,
  resolveScoreFinalization,
  sittingCloseForAttempt,
} from '../src/lib/exam-policy';

const closedAt = new Date('2027-01-01T10:00:00.000Z');
const openSitting = {
  status: 'OPEN',
  isPublic: true,
  endsAt: null,
  exam: { audience: 'PUBLIC', publicClosesAt: closedAt },
} as const;
const focusPolicy = { antiCheatEnabled: true, tabSwitchLimit: 3 };

assert.deepEqual(
  resolveInfractionPolicy({}, { antiCheatEnabled: false, tabSwitchLimit: 7 }),
  { antiCheatEnabled: false, tabSwitchLimit: 7 },
);
assert.deepEqual(
  resolveInfractionPolicy({ antiCheatEnabled: true, tabSwitchLimit: 4 }, focusPolicy),
  { antiCheatEnabled: true, tabSwitchLimit: 4 },
);
assert.equal(earlierDate(null, null), null);
assert.equal(earlierDate(closedAt, null)?.toISOString(), closedAt.toISOString());
assert.equal(
  earlierDate(null, closedAt)?.toISOString(),
  closedAt.toISOString(),
  'an omitted sitting close must not erase an exam-wide public close',
);
assert.equal(
  sittingCloseForAttempt(openSitting)?.toISOString(),
  closedAt.toISOString(),
  'public effective close must include exam publicClosesAt',
);
assert.equal(
  sittingCloseForAttempt({
    status: 'OPEN', isPublic: false, endsAt: null,
    exam: { audience: 'INSTITUTIONAL', publicClosesAt: closedAt },
  }),
  null,
  'an institutional exam public-close field must not leak into its sitting window',
);
assert.equal(attemptClosureReason({
  status: 'IN_PROGRESS', deadlineAt: null, tabSwitchCount: 0,
}, {
  status: 'CANCELLED', isPublic: false, endsAt: null,
  exam: { audience: 'INSTITUTIONAL', publicClosesAt: null },
}, focusPolicy, new Date()), 'AUTO_SUBMIT', 'cancelled sittings must close active attempts');

const deadline = effectiveAttemptDeadline(
  new Date('2027-01-01T11:00:00.000Z'),
  closedAt,
);
assert.equal(deadline?.toISOString(), closedAt.toISOString());
assert.equal(effectiveAttemptDeadline(null, null), null);

assert.equal(attemptClosureReason({
  status: 'IN_PROGRESS', deadlineAt: null, tabSwitchCount: 0,
}, openSitting, focusPolicy, closedAt), 'EXPIRED');
assert.equal(attemptClosureReason({
  status: 'IN_PROGRESS', deadlineAt: null, tabSwitchCount: 3,
}, {
  status: 'OPEN', isPublic: false, endsAt: null,
  exam: { audience: 'INSTITUTIONAL', publicClosesAt: null },
}, focusPolicy, new Date()), 'AUTO_SUBMIT');

const completed = {
  status: 'SUBMITTED', attemptNo: 2, tabSwitchCount: 0,
  retakeGrantedAt: null,
} as const;
assert.equal(resolveRetakePolicy({ allowRetake: true, maxAttempts: 2 }).maxAttempts, 2);
assert.equal(resolveRetakePolicy({ allowRetake: false, maxAttempts: 9 }).maxAttempts, 1);
assert.equal(resolveAttemptAccess(completed, { allowRetake: true, maxAttempts: 3 }, focusPolicy, 2).allowed, true);
assert.equal(resolveAttemptAccess(completed, { allowRetake: true, maxAttempts: 2 }, focusPolicy, 2).reason, 'MAX_ATTEMPTS');
assert.equal(resolveAttemptAccess(completed, { allowRetake: false, maxAttempts: 2 }, focusPolicy, 2).reason, 'ALREADY_TAKEN');
assert.equal(resolveAttemptAccess({ ...completed, retakeGrantedAt: new Date() }, { allowRetake: false, maxAttempts: 1 }, focusPolicy, 2).allowed, true);
assert.equal(resolveAttemptAccess({ ...completed, tabSwitchCount: 3 }, { allowRetake: true, maxAttempts: 3 }, focusPolicy, 2).reason, 'FOCUS_LOSS_RETAKE_REQUIRED');
assert.equal(resolveAttemptAccess({ ...completed, tabSwitchCount: 3, retakeGrantedAt: new Date() }, { allowRetake: false, maxAttempts: 1 }, focusPolicy, 2).allowed, true);
assert.equal(resolveAttemptAccess({ ...completed, tabSwitchCount: 3 }, { allowRetake: true, maxAttempts: 3 }, focusPolicy, 2).focusLossLocked, true);
assert.equal(resolveAttemptAccess({ ...completed, status: 'NOT_STARTED' }, { allowRetake: true, maxAttempts: 3 }, focusPolicy, 1).reason, 'NOT_COMPLETED');

assert.deepEqual(
  resolveScoreFinalization({ auto: false, endedReason: 'STUDENT_SUBMIT' }, null),
  { endedReason: 'STUDENT_SUBMIT', finalStatus: 'SUBMITTED' },
);
assert.deepEqual(
  resolveScoreFinalization({ auto: true, endedReason: 'INVIGILATOR_END' }, 'EXPIRED'),
  { endedReason: 'EXPIRED', finalStatus: 'AUTO_SUBMITTED' },
  'expiry must win over a concurrent invigilator close',
);
assert.deepEqual(
  resolveScoreFinalization({ auto: true, endedReason: 'INVIGILATOR_END' }, null),
  { endedReason: 'INVIGILATOR_END', finalStatus: 'TERMINATED' },
);
assert.deepEqual(
  resolveScoreFinalization({ auto: false, endedReason: 'STUDENT_SUBMIT' }, 'AUTO_SUBMIT'),
  { endedReason: 'AUTO_SUBMIT', finalStatus: 'AUTO_SUBMITTED' },
);
assert.deepEqual(
  resolveScoreFinalization({ auto: true, endedReason: 'AUTO_SUBMIT' }, null),
  { endedReason: 'AUTO_SUBMIT', finalStatus: 'AUTO_SUBMITTED' },
);

console.log('exam policy edge cases: 26 assertions passed');
