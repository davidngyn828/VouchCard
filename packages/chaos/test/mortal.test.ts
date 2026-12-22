import { randomUUID } from 'node:crypto';
import { createDb } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { mortal, Stopped } from './mortal';
import { sound } from './sound';
import { everyStop, healthy as services, world } from './world';

const healthy = createDb(TEST_APP_URL, 4);
afterAll(() => healthy.close());

const insert = (nonce: string) => sql`insert into simulated_chain_uses (network, asset, payer, nonce) values ('t', 't', 't', ${nonce})`;
const lock = (name: string) => sql`select pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
const stored = async (nonce: string) =>
  (await healthy.db.execute(sql`select 1 from simulated_chain_uses where nonce = ${nonce}`)).rows.length;
/** Drizzle wraps what the driver throws. */
const stopped = async (work: PromiseLike<unknown>) => {
  const error = await Promise.resolve(work).then(() => undefined, (e: Error) => e);
  expect(error instanceof Stopped || error?.cause instanceof Stopped).toBe(true);
};

describe('a process that can be stopped', () => {
  test('the chosen write lands, is never acknowledged, and nothing after it happens', async () => {
    const m = await mortal();
    const [first, second] = [randomUUID(), randomUUID()];
    m.dieAfter(1);
    await stopped(m.db.execute(insert(first)));
    await stopped(m.db.execute(insert(second)));
    await stopped(m.db.execute(sql`select 1`));
    await stopped(m.redis.get('anything'));
    expect([await stored(first), await stored(second)]).toEqual([1, 0]);
    await m.close();
  });

  test('a transaction is one write, counted when it commits', async () => {
    const m = await mortal();
    const [a, b] = [randomUUID(), randomUUID()];
    await m.db.transaction(async (tx) => {
      await tx.execute(insert(a));
      await tx.execute(insert(b));
    });
    expect(m.writes()).toBe(1);
    await m.redis.set(`chaos:${a}`, '1', 'EX', 60);
    await m.redis.multi().set(`chaos:${b}`, '1').expire(`chaos:${b}`, 60).exec();
    expect(m.writes()).toBe(3);
    expect(await m.redis.get(`chaos:${b}`)).toBe('1');
    await m.close();
  });

  test('a stopped process keeps nothing locked', { timeout: 10_000 }, async () => {
    const m = await mortal();
    const nonce = randomUUID();
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    m.dieAfter(1);
    const work = m.db.transaction(async (tx) => {
      await tx.execute(lock(nonce));
      locked();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await tx.execute(sql`select 1`);
    });
    await holding;
    await stopped(m.db.execute(insert(randomUUID())));
    await stopped(work);
    await healthy.db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '1s'`);
      await tx.execute(lock(nonce));
    });
    await m.close();
  });
});

describe('running a flow with a stop after each write', () => {
  const nothing = { recover: async () => {}, check: async () => {} };

  test('a flow that writes nothing is not a test of stopping', async () => {
    await expect(everyStop(async () => ({ act: async () => {}, ...nothing }))).rejects.toThrow('nothing to stop');
  });

  test('a run that never reaches its stop is reported', async () => {
    let runs = 0;
    await expect(everyStop(async (m) => {
      const first = runs++ === 0;
      return { act: async () => void (first && (await m.db.execute(insert(randomUUID())))), ...nothing };
    })).rejects.toThrow('did not stop');
  });
});

test('the books are not sound when an approved card has no unlock', async () => {
  const w = await world();
  const card = await w.approved(40);
  await sound(w.orgId);
  await services.redis.del(`vouch:unlock:${card.cardToken}`);
  await expect(sound(w.orgId)).rejects.toThrow('an approved card with no unlock');
});
