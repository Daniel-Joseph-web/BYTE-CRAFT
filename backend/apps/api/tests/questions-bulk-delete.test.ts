import { test } from 'node:test';
import assert from 'node:assert/strict';

// Keep these tests independent of Prisma's generated client and engine
// download. The real controller and audit code are loaded with a small fake
// database module; all methods used by the handlers are replaced below.
process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/bytecraft_test';
process.env.JWT_SECRET ||= 'a'.repeat(64);

const Module = require('node:module');
const originalLoad = Module._load;
class FakePrismaClient {
  question = {
    findMany: async () => [],
    findUnique: async () => null,
  };
}

let prisma: any;
let bulkDeleteQuestions: any;
let deleteQuestion: any;
try {
  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === '@bytecraft/db') {
      return {
        PrismaClient: FakePrismaClient,
        PrismaPg: class {
          constructor(..._args: unknown[]) {}
        },
        Prisma: {},
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  ({ prisma } = require('../src/lib/prisma'));
  ({ bulkDeleteQuestions, deleteQuestion } = require('../src/modules/content/questions.controller'));
} finally {
  Module._load = originalLoad;
}

const QUESTION_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_QUESTION_ID = '44444444-4444-4444-8444-444444444444';
const EXAM_QUESTION_ID = '55555555-5555-4555-8555-555555555555';
const ATTEMPT_QUESTION_ID = '66666666-6666-4666-8666-666666666666';
const ANSWER_QUESTION_ID = '77777777-7777-4777-8777-777777777777';
const MISSING_QUESTION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const VERSION_ID = '22222222-2222-4222-8222-222222222222';
const SECOND_VERSION_ID = '33333333-3333-4333-8333-333333333333';
const EXAM_VERSION_ID = '88888888-8888-4888-8888-888888888888';
const ATTEMPT_VERSION_ID = '99999999-9999-4999-8999-999999999999';
const ANSWER_VERSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACTOR_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const noHistory = () => ({ examQs: 0, attemptQs: 0, answers: 0, answerEvents: 0 });

function questionRow(id: string, versionId: string, counts = noHistory()) {
  return {
    id,
    courseId: null,
    subjectId: null,
    versions: [{ id: versionId, _count: counts }],
  };
}

function makeRequest(questionIds: string[], id = questionIds[0]) {
  return {
    body: { questionIds },
    params: { id },
    auth: { userId: ACTOR_ID, roles: ['ADMIN'] },
    ip: '127.0.0.1',
    get: (name: string) => (name.toLowerCase() === 'user-agent' ? 'test-agent' : undefined),
  };
}

function makeResponse() {
  const state: { body?: any } = {};
  const res: any = {
    locals: { requestId: 'bulk-delete-test-request' },
    json(body: unknown) {
      state.body = body;
      return res;
    },
  };
  return { res, state };
}

function stub(t: any, object: any, key: string, value: any) {
  const original = object[key];
  object[key] = value;
  t.after(() => {
    object[key] = original;
  });
}

type TxState = {
  deletedQuestionIds?: string[];
  examDeleteCalls: number;
  auditEntries: any[];
};

function createTx(state: TxState) {
  return {
    $executeRaw: async () => [],
    question: {
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
      delete: async () => ({}),
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        state.deletedQuestionIds = where.id.in;
        return { count: where.id.in.length };
      },
    },
    moderationReview: { deleteMany: async () => ({ count: 0 }) },
    examQuestion: {
      deleteMany: async () => {
        state.examDeleteCalls += 1;
        return { count: 0 };
      },
    },
    option: { deleteMany: async () => ({ count: 0 }) },
    questionVersion: { deleteMany: async () => ({ count: 1 }) },
    auditLog: {
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        // Prisma requires targetId; this mirrors the validation that made the
        // original bulk-delete transaction roll back.
        if (typeof data.targetId !== 'string' || data.targetId.length === 0) {
          throw new Error('Argument targetId is missing.');
        }
        state.auditEntries.push(data);
        return data;
      },
    },
  };
}

function stubTransaction(t: any, tx: any) {
  stub(t, prisma, '$transaction', async (callback: (transaction: any) => Promise<unknown>) =>
    callback(tx),
  );
}

test('bulk delete writes a complete audit entry before committing', async (t) => {
  const state: TxState = { examDeleteCalls: 0, auditEntries: [] };
  stub(t, prisma.question, 'findMany', async () => [questionRow(QUESTION_ID, VERSION_ID)]);
  stubTransaction(t, createTx(state));
  const { res, state: response } = makeResponse();

  await bulkDeleteQuestions(makeRequest([QUESTION_ID]), res);

  assert.deepEqual(response.body, { data: { deleted: 1, skippedInUse: 0, missing: 0 } });
  assert.deepEqual(state.deletedQuestionIds, [QUESTION_ID]);
  assert.equal(state.examDeleteCalls, 0);
  assert.equal(state.auditEntries.length, 1);
  assert.equal(state.auditEntries[0].action, 'question.bulk_delete');
  assert.equal(state.auditEntries[0].targetId, 'bulk');
  assert.deepEqual(state.auditEntries[0].after, { deletedCount: 1, skippedInUse: 0, missing: 0 });
});

test('bulk delete removes every unused question and preserves exam and candidate history', async (t) => {
  const rows = [
    questionRow(QUESTION_ID, VERSION_ID),
    questionRow(SECOND_QUESTION_ID, SECOND_VERSION_ID),
    questionRow(EXAM_QUESTION_ID, EXAM_VERSION_ID, { ...noHistory(), examQs: 1 }),
    questionRow(ATTEMPT_QUESTION_ID, ATTEMPT_VERSION_ID, { ...noHistory(), attemptQs: 1 }),
    questionRow(ANSWER_QUESTION_ID, ANSWER_VERSION_ID, {
      ...noHistory(),
      answers: 1,
      answerEvents: 1,
    }),
  ];
  const state: TxState = { examDeleteCalls: 0, auditEntries: [] };
  stub(t, prisma.question, 'findMany', async () => rows);
  stubTransaction(t, createTx(state));
  const { res, state: response } = makeResponse();

  await bulkDeleteQuestions(makeRequest([...rows.map((row) => row.id), MISSING_QUESTION_ID]), res);

  assert.deepEqual(response.body, { data: { deleted: 2, skippedInUse: 3, missing: 1 } });
  assert.deepEqual(state.deletedQuestionIds, [QUESTION_ID, SECOND_QUESTION_ID]);
  assert.equal(state.examDeleteCalls, 0);
  assert.equal(state.auditEntries.length, 1);
  assert.deepEqual(state.auditEntries[0].after, { deletedCount: 2, skippedInUse: 3, missing: 1 });
});

test('single delete refuses an exam-linked question without opening a transaction', async (t) => {
  stub(t, prisma.question, 'findUnique', async () =>
    questionRow(QUESTION_ID, VERSION_ID, { ...noHistory(), examQs: 1 }),
  );
  let transactionCalls = 0;
  stub(t, prisma, '$transaction', async () => {
    transactionCalls += 1;
  });
  const { res } = makeResponse();

  await assert.rejects(
    deleteQuestion(makeRequest([QUESTION_ID], QUESTION_ID), res),
    (error: any) => error.code === 'QUESTION_IN_USE',
  );
  assert.equal(transactionCalls, 0);
});

test('single delete removes an unreferenced question and writes its audit entry', async (t) => {
  stub(t, prisma.question, 'findUnique', async () => questionRow(QUESTION_ID, VERSION_ID));
  const state: TxState = { examDeleteCalls: 0, auditEntries: [] };
  stubTransaction(t, createTx(state));
  const { res, state: response } = makeResponse();

  await deleteQuestion(makeRequest([QUESTION_ID], QUESTION_ID), res);

  assert.equal(response.body.data.success, true);
  assert.equal(state.examDeleteCalls, 0);
  assert.equal(state.auditEntries.length, 1);
  assert.equal(state.auditEntries[0].action, 'question.delete');
  assert.equal(state.auditEntries[0].targetId, QUESTION_ID);
});
