/** The database or Redis away, or the background jobs not run. Nothing may be approved or lost. */
import { randomUUID } from 'node:crypto';
import { createDb } from '@vouchcard/db';
import { TEST_APP_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { createRedis } from '@vouchcard/unlock-store';
import { describe, expect, test } from 'vitest';
import { mortal } from './mortal';
import { sound } from './sound';
import {
  billing, gatekeeper, healthy, jobs, payments, settlement, USD, webhook, world, type Svc,
} from './world';

async function withoutDatabase(): Promise<Svc> {
  const gone = createDb(TEST_APP_URL, 1);
  await gone.close();
  return { db: gone.db, redis: healthy.redis };
}

async function withoutRedis(): Promise<Svc> {
  const redis = createRedis(TEST_REDIS_URL);
  await redis.connect();
  redis.disconnect();
  return { db: healthy.db, redis };
}

/** A purchase ready to charge, a charge held, and money owed. */
async function busy() {
  const w = await world();
  const card = await w.approved(40);
  const purchase = await w.held(100);
  const owed = await w.held(50);
  await w.send(settlement(healthy), owed.event('capture', { amount_cents: 5_000 }));
  return { w, card, purchase, before: await w.balances() };
}

describe('the database away', () => {
  test('nothing is approved and nothing is posted', async () => {
    const { w, card, purchase, before } = await busy();
    const down = await withoutDatabase();
    const clearance = await w.clear(gatekeeper(down), w.request(20));
    expect(clearance.status).toBeGreaterThanOrEqual(500);
    const charged = await w.charge(webhook(down), w.authorization(card, `tx_${randomUUID()}`, 40));
    expect(charged.body.result).toBe('DECLINED');
    expect((await w.send(settlement(down), purchase.event('capture', { amount_cents: 10_000 }))).status).toBe(503);
    const bank = { payment_ref: randomUUID(), org_id: w.orgId, amount_cents: 1_000 };
    expect((await w.repay(billing(down), bank)).status).toBe(503);
    expect((await w.pay(payments(down), w.micro().body)).status).toBeGreaterThanOrEqual(500);
    expect(await w.balances()).toEqual(before);
    await sound(w.orgId);
  });
});

describe('Redis away', () => {
  test('nothing is approved, and money that has moved is still posted', async () => {
    const { w, card, purchase, before } = await busy();
    const down = await withoutRedis();
    const clearance = await w.clear(gatekeeper(down), w.request(20));
    expect(clearance.body).toMatchObject({ status: 'DENIED', reasons: ['UNLOCK_UNAVAILABLE'] });
    const charged = await w.charge(webhook(down), w.authorization(card, `tx_${randomUUID()}`, 40));
    expect(charged.body.result).toBe('DECLINED');
    expect(await w.balances()).toEqual(before);
    await w.send(settlement(down), purchase.event('capture', { amount_cents: 10_000 }));
    expect((await w.balances()).owed).toBe(150n * USD);
    await sound(w.orgId);
  });

  test('an unlock lost after a purchase was approved, the charge is declined and nothing is left open', async () => {
    const w = await world();
    const card = await w.approved(40);
    const bystander = `chaos:${randomUUID()}`;
    await healthy.redis.set(bystander, '1', 'EX', 60);
    await healthy.redis.del(`vouch:unlock:${card.cardToken}`);
    const charged = await w.charge(webhook(healthy), w.authorization(card, `tx_${randomUUID()}`, 40));
    expect(charged.body).toEqual({ result: 'DECLINED', reasons: ['NO_UNLOCK'] });
    await jobs(20);
    expect(await w.balances()).toMatchObject({ held: 0n, owed: 0n });
    await sound(w.orgId);
    // Losing this purchase's unlock is the case under test; nothing else in Redis is the test's to remove.
    expect(await healthy.redis.get(bystander)).toBe('1');
  });
});

test('jobs not run for eight days, then run once, leave the books sound', async () => {
  const w = await world();
  const broken = async (n: number, work: (m: Awaited<ReturnType<typeof mortal>>) => Promise<unknown>) => {
    const m = await mortal();
    m.dieAfter(n);
    await work(m).catch(() => {});
    expect(m.dead()).toBe(true);
    await m.close();
  };
  const card = await w.approved(40);
  await broken(2, (m) => w.charge(webhook(m), w.authorization(card, `tx_${randomUUID()}`, 40)));
  await broken(3, (m) => w.clear(gatekeeper(m), w.request(20)));
  const purchase = await w.held(100);
  await broken(1, (m) => w.send(settlement(m), purchase.event('capture', { amount_cents: 10_000 })));
  await broken(2, (m) => w.pay(payments(m), w.micro().body));
  await jobs(8 * 24 * 60);
  expect(await w.balances()).toMatchObject({ held: 0n, owed: 100n * USD });
  await sound(w.orgId);
});
