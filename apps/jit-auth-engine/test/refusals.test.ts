import { authorizationRefusals, virtualCards } from '@vouchcard/db';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { Deps } from '../src/app';
import { db, redis, store, world, type Payload } from './helpers';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type World = Awaited<ReturnType<typeof world>>;

const rows = (w: World) => db.select().from(authorizationRefusals).where(eq(authorizationRefusals.orgId, w.orgId));
/** Rows are written after the answer has gone. */
const recorded = (w: World, reasons: string[][]) =>
  expect.poll(async () => (await rows(w)).map((r) => r.reasons)).toEqual(reasons);

/** The real database, with something done in place of writing a refusal. */
const onRefusalInsert = (real: Deps['db'], act: () => Promise<unknown>): Deps['db'] =>
  new Proxy(real, {
    get(target, property, receiver) {
      if (property !== 'insert') return Reflect.get(target, property, receiver);
      return (table: never) => {
        if (table !== (authorizationRefusals as never)) return target.insert(table);
        return { values: (v: never) => ({ onConflictDoNothing: async () => { await act(); return target.insert(table).values(v); } }) };
      };
    },
  });

describe('refused charges are recorded', () => {
  test.each([
    ['OVER_MAXIMUM', (w: World, token: string): Payload => w.payload(token, 41300)],
    ['MERCHANT_MISMATCH', (w: World, token: string): Payload =>
      w.payload(token, 100, { merchant: { descriptor: 'OTHER SHOP', mcc: '5734' } })],
  ])('%s is recorded against the clearance', async (reason, body) => {
    const w = await world();
    const { token, clearanceId } = await w.cleared();
    expect(await w.auth(body(w, token))).toEqual({ result: 'DECLINED', reasons: [reason] });
    await recorded(w, [[reason]]);
    expect((await rows(w))[0]).toMatchObject({ clearanceId, issuerProvider: 'simulated' });
    expect(await w.txRows()).toEqual([]);
  });

  test.each<[string, (w: World, token: string) => Promise<unknown>]>([
    ['NO_UNLOCK', (_w, token) => redis.del(`vouch:unlock:${token}`)],
    ['CARD_CLOSED', (_w, token) => db.update(virtualCards).set({ status: 'USED' }).where(eq(virtualCards.token, token))],
    ['UNLOCK_CLAIMED', (_w, token) => store.claim(token, 'tx_someone_else')],
  ])('%s is recorded', async (reason, arrange) => {
    const w = await world();
    const { token } = await w.cleared();
    await arrange(w, token);
    expect((await w.auth(w.payload(token))).reasons).toEqual([reason]);
    await recorded(w, [[reason]]);
  });

  test('a timeout before the transaction exists is recorded', async () => {
    const w = await world({
      deps: (d) => ({ deadlineMs: 50, store: { ...d.store, get: async (t) => { await sleep(150); return d.store.get(t); } } }),
    });
    const { token } = await w.cleared();
    expect((await w.auth(w.payload(token))).reasons).toEqual(['TIMEOUT']);
    await recorded(w, [['TIMEOUT']]);
  });

  test('a redelivery adds no second row, and an unknown card records nothing', async () => {
    const w = await world();
    const { token } = await w.cleared();
    const body = w.payload(token, 41300);
    await w.auth(body);
    await w.auth(body);
    await w.auth(w.payload(`tok_${randomBytes(32).toString('hex')}`));
    await sleep(200);
    await recorded(w, [['OVER_MAXIMUM']]);
  });

  test.each<[string, () => Promise<unknown>]>([
    ['fails', () => Promise.reject(new Error('boom'))],
    ['is slower than the deadline', () => sleep(300)],
  ])('a record that %s changes neither the answer nor its reason', async (_name, act) => {
    const w = await world({ deps: (d) => ({ deadlineMs: 100, db: onRefusalInsert(d.db, act) }) });
    const { token } = await w.cleared();
    expect(await w.auth(w.payload(token, 41300))).toEqual({ result: 'DECLINED', reasons: ['OVER_MAXIMUM'] });
    await sleep(400);
  });
});
