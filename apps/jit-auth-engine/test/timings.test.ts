import { randomBytes } from 'node:crypto';
import { createDb, decisionTimings, timingRecorder } from '@vouchcard/db';
import { TEST_ADMIN_URL, TEST_APP_URL } from '@vouchcard/db/testing';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { expect, test, vi } from 'vitest';
import { db, store, world } from './helpers';

const timed = (orgId: string) => db.select().from(decisionTimings).where(eq(decisionTimings.orgId, orgId));
const arrived = (orgId: string, count: number) => vi.waitFor(async () => expect(await timed(orgId)).toHaveLength(count));
const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
const timings = timingRecorder(db);

test('approvals and declines are timed once, under their transaction', async () => {
  const w = await world({ deps: () => ({ timings }) });
  const { token, clearanceId } = await w.cleared();
  const body = w.payload(token);
  expect((await w.auth(body)).result).toBe('APPROVED');
  await arrived(w.orgId, 1);
  expect((await timed(w.orgId))[0]).toMatchObject({
    kind: 'AUTHORIZATION', ref: body.transaction_id, clearanceId, outcome: 'ANSWERED',
  });
  await w.auth(body);
  await pause();
  expect(await timed(w.orgId)).toHaveLength(1);
  expect((await w.auth(w.payload(token))).result).toBe('DECLINED');
  await arrived(w.orgId, 2);
});

test('an unknown card is not timed', async () => {
  const w = await world({ deps: () => ({ timings }) });
  await w.auth(w.payload(`tok_${randomBytes(32).toString('hex')}`));
  await pause();
  expect(await timed(w.orgId)).toHaveLength(0);
});

test('a timeout is recorded as one', async () => {
  const slow = { ...store, getDecision: async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return undefined;
  } };
  const w = await world({ deps: () => ({ timings, store: slow, deadlineMs: 1 }) });
  const { token } = await w.cleared();
  expect((await w.auth(w.payload(token))).reasons).toEqual(['TIMEOUT']);
  await arrived(w.orgId, 1);
  expect((await timed(w.orgId))[0]!.outcome).toBe('TIMED_OUT');
});

test('a failing timing write changes nothing', async () => {
  const broken = { select: db.select.bind(db), insert: () => { throw new Error('no table'); } } as unknown as typeof db;
  const w = await world({ deps: () => ({ timings: timingRecorder(broken) }) });
  const { token } = await w.cleared();
  expect((await w.auth(w.payload(token))).result).toBe('APPROVED');
});

test('hanging timing writes change nothing', async () => {
  const own = createDb(TEST_APP_URL, 2);
  const admin = new pg.Client({ connectionString: TEST_ADMIN_URL });
  await admin.connect();
  try {
    const w = await world({ deps: () => ({ timings: timingRecorder(own.db) }) });
    const tokens: string[] = [];
    for (let i = 0; i < 30; i++) tokens.push((await w.cleared()).token);
    await admin.query('begin');
    await admin.query('lock table decision_timings in access exclusive mode');
    const answers = [];
    for (const token of tokens) answers.push((await w.auth(w.payload(token, 100))).result);
    expect(answers).toEqual(Array(30).fill('APPROVED'));
  } finally {
    await admin.query('rollback');
    await admin.end();
    await own.close();
  }
});
