import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/bytecraft_test';
process.env.JWT_SECRET ||= 'a'.repeat(64);

const Module = require('node:module');
const originalLoad = Module._load;
const prisma: any = {
  sitting: { findUnique: async () => null },
  $transaction: async () => undefined,
};
const reachedTransaction = new Error('reached transaction');

try {
  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === '@bytecraft/db') {
      return { Prisma: { Decimal: class FakeDecimal { constructor(public value: unknown) {} } } };
    }
    if (request === '../../lib/prisma') return { prisma };
    if (request === '../../lib/media') {
      return { mediaUrl: (value: unknown) => value, mediaView: (value: unknown) => value };
    }
    if (request === '../../lib/settings') {
      return {
        getGroup: async (group: string) => group === 'general'
          ? { liveExamMode: true }
          : { shuffleQuestions: false, shuffleOptions: false, autosaveSeconds: 30, heartbeatSeconds: 15 },
      };
    }
    if (request === '../public-exams/scoring') {
      return {
        readSelectedPositions: () => [],
        scoreAttempt: async () => undefined,
        handleClosedAttemptError: async () => undefined,
      };
    }
    if (request === '../public-exams/attempt-security') {
      return { recordTabSwitchViolation: async () => undefined, recordAttemptClientEvent: async () => undefined };
    }
    if (request === '../admin/results.controller') {
      return { buildAttemptScriptPayload: () => ({}) };
    }
    if (request === '../../lib/realtime') return { publishRealtimeEvent: async () => undefined };
    if (request === '../../lib/notify') return { notifyUsers: async () => undefined };
    if (request === '../../lib/rate-limiter') {
      return {
        checkAccessCodeRateLimit: async () => undefined,
        clearFailedAccessCode: async () => undefined,
        recordFailedAccessCode: async () => undefined,
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  var studentService = require('../src/modules/student/student.service');
} finally {
  Module._load = originalLoad;
}

const SITTING_ID = '22222222-2222-4222-8222-222222222222';
const EXAM_ID = '11111111-1111-4111-8111-111111111111';
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';
const STUDENT_ID = '44444444-4444-4444-8444-444444444444';

function sittingWithAttempts(attempts: unknown[]) {
  return {
    id: SITTING_ID,
    examId: EXAM_ID,
    status: 'OPEN',
    startsAt: new Date(Date.now() - 60_000),
    endsAt: null,
    durationMin: 60,
    lateGraceMin: 15,
    accessCodeHash: 'hashed-access-code',
    isPublic: false,
    venue: null,
    students: [{ studentId: STUDENT_ID }],
    attempts,
    exam: {
      id: EXAM_ID,
      courseId: null,
      status: 'APPROVED',
      settings: {},
      audience: 'INSTITUTIONAL',
      publicClosesAt: null,
      course: null,
      session: null,
      sections: [{
        id: '55555555-5555-4555-8555-555555555555',
        weight: 1,
        questions: [{
          questionVersionId: '66666666-6666-4666-8666-666666666666',
          version: { marks: 1, options: [] },
        }],
      }],
    },
  };
}

test('start access code is required only when there is no active attempt to resume', async (t) => {
  await t.test('resumes an active attempt without asking for the code again', async () => {
    prisma.sitting.findUnique = async () => sittingWithAttempts([{ id: ATTEMPT_ID, status: 'IN_PROGRESS' }]);
    prisma.$transaction = async () => { throw reachedTransaction; };

    await assert.rejects(
      studentService.startSittingAttempt(STUDENT_ID, SITTING_ID),
      (error: unknown) => error === reachedTransaction,
    );
  });

  await t.test('still requires the access code for a new attempt', async () => {
    prisma.sitting.findUnique = async () => sittingWithAttempts([]);
    let transactionCalled = false;
    prisma.$transaction = async () => { transactionCalled = true; };

    await assert.rejects(
      studentService.startSittingAttempt(STUDENT_ID, SITTING_ID),
      (error: any) => error.code === 'ACCESS_CODE_REQUIRED',
    );
    assert.equal(transactionCalled, false);
  });
});
