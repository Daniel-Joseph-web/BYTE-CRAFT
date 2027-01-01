import { test } from 'node:test';
import assert from 'node:assert/strict';

// Keep this unit test independent of Prisma's generated client and engine
// download. The real controller and audit code are loaded with a small fake
// database module; all methods used by the handler are replaced below.
process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/bytecraft_test';
process.env.JWT_SECRET ||= 'a'.repeat(64);

const Module = require('node:module');
const originalLoad = Module._load;
class FakePrismaClient {
  question = {};
  attemptQuestion = {};
}

let prisma: any;
let bulkDeleteQuestions: any;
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
  ({ bulkDeleteQuestions } = require('../src/modules/content/questions.controller'));
} finally {
  Module._load = originalLoad;
}

const QUESTION_ID = '11111111-1111-4111-8111-111111111111';
const VERSION_ID = '22222222-2222-4222-8222-222222222222';
const ACTOR_ID = '33333333-3333-4333-8333-333333333333';

test('bulk delete writes a complete audit entry before committing', async (t) => {
  const originals = {
    findQuestions: prisma.question.findMany,
    findAttemptQuestions: prisma.attemptQuestion.findMany,
    transaction: prisma.$transaction,
  };
  const auditEntries: any[] = [];
  let deletedQuestionIds: string[] | undefined;

  t.after(() => {
    prisma.question.findMany = originals.findQuestions;
    prisma.attemptQuestion.findMany = originals.findAttemptQuestions;
    prisma.$transaction = originals.transaction;
  });

  prisma.question.findMany = async () => [
    { id: QUESTION_ID, versions: [{ id: VERSION_ID }] },
  ];
  prisma.attemptQuestion.findMany = async () => [];

  const tx = {
    $executeRaw: async () => [],
    question: {
      updateMany: async () => ({ count: 1 }),
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        deletedQuestionIds = where.id.in;
        return { count: where.id.in.length };
      },
    },
    moderationReview: { deleteMany: async () => ({ count: 0 }) },
    examQuestion: { deleteMany: async () => ({ count: 0 }) },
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
        auditEntries.push(data);
        return data;
      },
    },
  };

  prisma.$transaction = async (callback: (transaction: typeof tx) => Promise<unknown>) =>
    callback(tx);

  let responseBody: any;
  const req = {
    body: { questionIds: [QUESTION_ID] },
    auth: { userId: ACTOR_ID, roles: ['ADMIN'] },
    ip: '127.0.0.1',
    get: (name: string) => (name.toLowerCase() === 'user-agent' ? 'test-agent' : undefined),
  };
  const res = {
    locals: { requestId: 'bulk-delete-test-request' },
    json(body: unknown) {
      responseBody = body;
      return this;
    },
  };

  await bulkDeleteQuestions(req, res);

  assert.deepEqual(responseBody, { data: { deleted: 1, skippedInUse: 0 } });
  assert.deepEqual(deletedQuestionIds, [QUESTION_ID]);
  assert.equal(auditEntries.length, 1);
  assert.equal(auditEntries[0].action, 'question.bulk_delete');
  assert.equal(auditEntries[0].targetId, 'bulk');
  assert.deepEqual(auditEntries[0].after, { deletedCount: 1, skippedInUse: 0 });
});
