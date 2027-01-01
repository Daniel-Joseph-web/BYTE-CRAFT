import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  DEFAULT_TAB_SWITCH_LIMIT,
  attemptDeadline,
  hasRetakeGrant,
  isActiveAttemptStatus,
  isAttemptPastDeadline,
  isCompletedAttemptStatus,
  isSittingPastClose,
  resolveRetakePolicy,
  resolveTabSwitchLimit,
} = require('../src/lib/exam-policy');

const at = (iso: string) => new Date(iso);

test('focus-loss policy is bounded and defaults to three strikes', () => {
  assert.equal(DEFAULT_TAB_SWITCH_LIMIT, 3);
  assert.equal(resolveTabSwitchLimit(undefined), 3);
  assert.equal(resolveTabSwitchLimit(0), 3);
  assert.equal(resolveTabSwitchLimit(-1), 3);
  assert.equal(resolveTabSwitchLimit(2.5), 3);
  assert.equal(resolveTabSwitchLimit(1), 1);
  assert.equal(resolveTabSwitchLimit(20), 20);
  assert.equal(resolveTabSwitchLimit(21), 20);
});

test('a blank closing window never expires a sitting', () => {
  const now = at('2027-01-01T10:00:00.000Z');
  assert.equal(isSittingPastClose(null, now), false);
  assert.equal(isSittingPastClose(undefined, now), false);
  assert.equal(isSittingPastClose(at('2027-01-01T10:00:01.000Z'), now), false);
  assert.equal(isSittingPastClose(now, now), true);
  assert.equal(isSittingPastClose(at('2027-01-01T09:59:59.000Z'), now), true);
});

test('attempt deadlines use duration and are capped only by a finite close', () => {
  const started = at('2027-01-01T10:00:00.000Z');
  const durationDeadline = at('2027-01-01T11:00:00.000Z');
  assert.deepEqual(attemptDeadline(started, 60, null), durationDeadline);
  assert.deepEqual(attemptDeadline(started, 60, undefined), durationDeadline);
  assert.deepEqual(
    attemptDeadline(started, 60, at('2027-01-01T10:30:00.000Z')),
    at('2027-01-01T10:30:00.000Z'),
  );
  assert.deepEqual(attemptDeadline(started, 60, durationDeadline), durationDeadline);
});

test('candidate timer and sitting close expire at the exact boundary', () => {
  const now = at('2027-01-01T10:00:00.000Z');
  assert.equal(isAttemptPastDeadline(at('2027-01-01T10:00:01.000Z'), null, now), false);
  assert.equal(isAttemptPastDeadline(now, null, now), true);
  assert.equal(isAttemptPastDeadline(null, now, now), true);
  assert.equal(isAttemptPastDeadline(null, null, now), false);
});

test('active and completed statuses include paused and expired attempts', () => {
  assert.equal(isActiveAttemptStatus('IN_PROGRESS'), true);
  assert.equal(isActiveAttemptStatus('PAUSED'), true);
  assert.equal(isActiveAttemptStatus('SUBMITTED'), false);
  for (const status of ['SUBMITTED', 'AUTO_SUBMITTED', 'TERMINATED', 'EXPIRED']) {
    assert.equal(isCompletedAttemptStatus(status), true);
  }
  assert.equal(isCompletedAttemptStatus('IN_PROGRESS'), false);
});

test('retake policy normalizes legacy multi-attempt settings', () => {
  assert.deepEqual(resolveRetakePolicy({}), { allowRetake: false, maxAttempts: 1 });
  assert.deepEqual(resolveRetakePolicy({ allowRetake: false, maxAttempts: 8 }), {
    allowRetake: false,
    maxAttempts: 1,
  });
  assert.deepEqual(resolveRetakePolicy({ allowRetake: true, maxAttempts: 1 }), {
    allowRetake: true,
    maxAttempts: 2,
  });
  assert.deepEqual(resolveRetakePolicy({ allowRetake: true, maxAttempts: 4 }), {
    allowRetake: true,
    maxAttempts: 4,
  });
  assert.deepEqual(resolveRetakePolicy({ allowRetake: true, maxAttempts: 30 }), {
    allowRetake: true,
    maxAttempts: 20,
  });
});

test('an admin grant authorizes only a completed attempt', () => {
  const granted = at('2027-01-01T12:00:00.000Z');
  assert.equal(hasRetakeGrant({ status: 'AUTO_SUBMITTED', retakeGrantedAt: granted }), true);
  assert.equal(hasRetakeGrant({ status: 'IN_PROGRESS', retakeGrantedAt: granted }), false);
  assert.equal(hasRetakeGrant({ status: 'SUBMITTED', retakeGrantedAt: null }), false);
});
