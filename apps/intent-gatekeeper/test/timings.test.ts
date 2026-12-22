import { decisionTimings, timingRecorder } from '@vouchcard/db';
import { signDecision } from '@vouchcard/mandate-dsl';
import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { call, db, usd, world } from './helpers';

const record = timingRecorder(db);
const timed = (orgId: string) => db.select().from(decisionTimings).where(eq(decisionTimings.orgId, orgId));
const arrived = (orgId: string, count: number) => vi.waitFor(async () => expect(await timed(orgId)).toHaveLength(count));
const pause = () => new Promise((resolve) => setTimeout(resolve, 100));

test('each request is timed once, after it is answered; a replay adds nothing', async () => {
  const w = await world({ timings: record });
  w.verifier.answer = async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { verdict: 'MATCH', flags: [], reason: 'ok' };
  };
  const body = w.request();
  const { clearanceId } = (await w.clear(body)).json();
  await arrived(w.orgId, 1);
  const [row] = await timed(w.orgId);
  expect(row).toMatchObject({ kind: 'CLEARANCE', ref: clearanceId, clearanceId, outcome: 'ANSWERED' });
  expect(row!.ms).toBeGreaterThanOrEqual(45);
  await w.clear(body);
  await pause();
  expect(await timed(w.orgId)).toHaveLength(1);
});

test('a purchase that waits is timed once, and approving it adds nothing', async () => {
  const w = await world({ timings: record, mandate: { escalation: { amount_over: usd(1) } } });
  const { clearanceId } = (await w.clear()).json();
  await arrived(w.orgId, 1);
  const view = (await call(w.app, 'GET', `/v1/intents/${clearanceId}`, undefined, w.principal)).json();
  const signature = signDecision(
    { clearanceId, requestHash: view.requestHash, maxMicros: view.maxAmount, decision: 'APPROVE' }, w.principal.keys.privateKeyPem,
  );
  const res = await call(w.app, 'POST', `/v1/intents/${clearanceId}/approve`, { decision: 'APPROVE', signature }, w.principal);
  expect(res.json().status).toBe('APPROVED');
  await pause();
  expect(await timed(w.orgId)).toHaveLength(1);
});

test('a recorder drops what it has no room for', async () => {
  const one = timingRecorder(db, 1);
  let finish!: () => void;
  const second = vi.fn(async () => undefined);
  one(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
  one(second);
  expect(second).not.toHaveBeenCalled();
  finish();
  await pause();
  one(second);
  expect(second).toHaveBeenCalledTimes(1);
});
