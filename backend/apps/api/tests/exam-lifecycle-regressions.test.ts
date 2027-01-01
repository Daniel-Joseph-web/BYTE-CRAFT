import { test } from 'node:test';
import assert from 'node:assert/strict';

// These are controller-level regressions, not database integration tests. Load
// the real handlers with a small Prisma double so they remain runnable without
// a database or Prisma engine download.
process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/bytecraft_test';
process.env.JWT_SECRET ||= 'a'.repeat(64);

const Module = require('node:module');
const originalLoad = Module._load;
const prisma: any = { exam: {}, attempt: {}, result: {} };
const actor = {
  actorId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  actorRole: 'ADMIN',
  ip: '127.0.0.1',
  userAgent: 'test-agent',
  requestId: 'exam-lifecycle-test',
};

class FakeDecimal {
  value: unknown;
  constructor(value: unknown) { this.value = value; }
  valueOf() { return Number(this.value); }
  toString() { return String(this.value); }
}

try {
  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === '@bytecraft/db') return { Prisma: { Decimal: FakeDecimal } };
    if (request === '../../lib/prisma') return { prisma };
    if (request === '../../lib/audit') {
      return { actorFrom: () => actor, writeAudit: async () => undefined };
    }
    if (request === '../../lib/notify') return { notifyUsers: async () => undefined };
    if (request === '../../config/env') return { env: { WEB_ORIGIN: 'http://localhost' } };
    if (request === '../../lib/media') {
      return { mediaUrl: (value: unknown) => value, mediaView: (value: unknown) => value };
    }
    if (request === './exams.service') {
      return { ownedExamWhere: () => ({}), materializePaper: async () => undefined };
    }
    if (request === '../public-exams/scoring') {
      return { readSelectedPositions: () => [] };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  var examController = require('../src/modules/content/exams.controller');
  var resultsController = require('../src/modules/admin/results.controller');
} finally {
  Module._load = originalLoad;
}

const EXAM_ID = '11111111-1111-4111-8111-111111111111';
const SITTING_ID = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';
const RESULT_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR_ID = actor.actorId;

function request(id: string, body: Record<string, unknown> = {}) {
  return {
    params: { id },
    body,
    auth: { userId: ACTOR_ID, roles: ['ADMIN'] },
    ip: '127.0.0.1',
    get: (name: string) => (name.toLowerCase() === 'user-agent' ? 'test-agent' : undefined),
  } as any;
}

function response() {
  const res: any = {
    locals: { requestId: actor.requestId },
    json(payload: unknown) { this.payload = payload; return this; },
    status(code: number) { this.statusCode = code; return this; },
    end() { this.ended = true; return this; },
  };
  return res;
}

function stub(t: any, object: any, key: string, value: any) {
  const original = object[key];
  object[key] = value;
  t.after(() => { object[key] = original; });
}

function transaction(t: any, tx: any) {
  stub(t, prisma, '$transaction', async (callback: (transaction: any) => Promise<unknown>) => callback(tx));
}

const evidenceCases = [
  { name: 'an in-progress status', status: 'IN_PROGRESS', questions: 0, answers: 0, results: 0 },
  { name: 'assigned questions', status: 'NOT_STARTED', questions: 1, answers: 0, results: 0 },
  { name: 'saved answers', status: 'NOT_STARTED', questions: 0, answers: 1, results: 0 },
  { name: 'result history', status: 'NOT_STARTED', questions: 0, answers: 0, results: 1 },
];

function attemptRow(evidence: (typeof evidenceCases)[number]) {
  return {
    id: ATTEMPT_ID,
    status: evidence.status,
    _count: { questions: evidence.questions, answers: evidence.answers, results: evidence.results },
  };
}

test('exam update refuses every status or evidence-bearing attempt', async (t) => {
  let transactionCalls = 0;
  stub(t, prisma, '$transaction', async () => { transactionCalls += 1; });
  stub(t, prisma.exam, 'findFirst', async () => ({
    id: EXAM_ID,
    audience: 'INSTITUTIONAL',
    courseId: null,
    subjectId: '55555555-5555-4555-8555-555555555555',
    status: 'APPROVED',
    settings: {},
    _count: { sittings: 1 },
  }));

  for (const evidence of evidenceCases) {
    stub(t, prisma.attempt, 'count', async ({ where }: any) => {
      // Evaluate the same OR clauses used by the controller against the fake
      // row, rather than merely returning a hard-coded conflict.
      const row = attemptRow(evidence);
      const matches = where.OR.some((clause: any) => {
        if (clause.status) return row.status !== 'NOT_STARTED';
        if (clause.questions) return row._count.questions > 0;
        if (clause.answers) return row._count.answers > 0;
        if (clause.results) return row._count.results > 0;
        return false;
      });
      return matches ? 1 : 0;
    });
    await assert.rejects(
      examController.updateExam(request(EXAM_ID, { title: 'Changed' }), response()),
      (error: any) => error.code === 'EXAM_IN_USE',
      evidence.name,
    );
  }
  assert.equal(transactionCalls, 0);
});

test('exam update still permits a clean not-started placeholder', async (t) => {
  let updated = 0;
  stub(t, prisma.exam, 'findFirst', async () => ({
    id: EXAM_ID,
    audience: 'INSTITUTIONAL',
    courseId: null,
    subjectId: '55555555-5555-4555-8555-555555555555',
    status: 'APPROVED',
    settings: {},
    _count: { sittings: 1 },
  }));
  stub(t, prisma.exam, 'findUnique', async () => null);
  stub(t, prisma.attempt, 'count', async () => 0);
  transaction(t, {
    exam: { update: async () => { updated += 1; } },
  });
  const res = response();
  await examController.updateExam(request(EXAM_ID, { title: 'Changed' }), res);
  assert.equal(updated, 1);
  assert.deepEqual(res.payload, { data: null });
});

test('exam deletion refuses status, question, answer, and result evidence', async (t) => {
  let transactionCalls = 0;
  stub(t, prisma, '$transaction', async () => { transactionCalls += 1; });
  for (const evidence of evidenceCases) {
    stub(t, prisma.exam, 'findFirst', async () => ({
      id: EXAM_ID,
      title: 'Exam',
      sittings: [{
        id: SITTING_ID,
        batches: [],
        attempts: [attemptRow(evidence)],
        _count: { incidents: 0 },
      }],
    }));
    await assert.rejects(
      examController.deleteExam(request(EXAM_ID), response()),
      (error: any) => error.code === 'EXAM_IN_USE',
      evidence.name,
    );
  }
  assert.equal(transactionCalls, 0);
});

test('exam deletion still permits a clean not-started placeholder', async (t) => {
  let deleted = 0;
  stub(t, prisma.exam, 'findFirst', async () => ({
    id: EXAM_ID,
    title: 'Exam',
    sittings: [{
      id: SITTING_ID,
      batches: [],
      attempts: [{ id: ATTEMPT_ID, status: 'NOT_STARTED', _count: { questions: 0, answers: 0, results: 0 } }],
      _count: { incidents: 0 },
    }],
  }));
  transaction(t, {
    sittingInvigilator: { deleteMany: async () => ({ count: 0 }) },
    sittingStudent: { deleteMany: async () => ({ count: 0 }) },
    sitting: { deleteMany: async () => ({ count: 1 }) },
    exam: { delete: async () => { deleted += 1; } },
  });
  const res = response();
  await examController.deleteExam(request(EXAM_ID), res);
  assert.equal(deleted, 1);
  assert.equal(res.statusCode, 204);
  assert.equal(res.ended, true);
});

function currentResult(isCurrent = true) {
  return {
    id: RESULT_ID,
    attemptId: ATTEMPT_ID,
    isCurrent,
    scoreVersion: 1,
    rawScore: 1,
    maxScore: 2,
    percent: 50,
    grade: 'C',
    attempt: { sittingId: SITTING_ID },
  };
}

test('score override re-reads after locking and rejects a superseded version', async (t) => {
  const operations: string[] = [];
  stub(t, prisma.result, 'findUnique', async () => currentResult());
  transaction(t, {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.reduce(
        (text, part, index) => text + part + (index < values.length ? `$${index + 1}` : ''),
        '',
      );
      operations.push(`lock:${sql.trim()}`);
      return [];
    },
    result: {
      findUnique: async () => {
        operations.push('reread');
        return currentResult(false);
      },
      update: async () => { throw new Error('must not update a stale result'); },
      create: async () => { throw new Error('must not create a stale version'); },
    },
  });
  await assert.rejects(
    resultsController.overrideScore(request(RESULT_ID, { newRawScore: 0 }), response()),
    (error: any) => error.code === 'STALE_RESULT',
  );
  assert.deepEqual(operations, [
    'lock:SELECT id FROM sittings WHERE id = $1 FOR UPDATE',
    'lock:SELECT id FROM attempts WHERE id = $1 FOR UPDATE',
    'reread',
  ]);
});

test('score override writes one amended version after the locked re-read', async (t) => {
  const created: any[] = [];
  stub(t, prisma.result, 'findUnique', async () => currentResult());
  transaction(t, {
    $queryRaw: async () => [],
    result: {
      findUnique: async () => currentResult(),
      update: async () => ({}),
      create: async ({ data }: any) => {
        created.push(data);
        return { ...data, id: '66666666-6666-4666-8666-666666666666' };
      },
    },
    gradeBand: { findMany: async () => [] },
    scoreChange: { create: async () => ({}) },
    resultBatch: { updateMany: async () => ({ count: 1 }) },
  });
  const res = response();
  await resultsController.overrideScore(request(RESULT_ID, { newRawScore: 0 }), res);
  assert.equal(created.length, 1);
  assert.equal(created[0].scoreVersion, 2);
  assert.equal(created[0].isCurrent, true);
  assert.equal(res.payload.data.status, 'AMENDED');
});
