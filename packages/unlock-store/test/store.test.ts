import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createRedis, unlockStore, type Unlock } from '../src/index';

const redis = createRedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:63799');
const store = unlockStore(redis);
beforeAll(() => redis.connect());
afterAll(() => redis.quit());

const unlock = (): Unlock => ({
  cardId: randomUUID(), cardToken: `tok_${randomUUID()}`, clearanceId: randomUUID(), orgId: randomUUID(),
  mandateId: randomUUID(), agentDid: 'did:x:1', maxMicros: '100', currency: 'USD', merchant: 'ACME', firstTimeMerchant: true,
});

describe('unlock store', () => {
  test('returns what was put', async () => {
    const u = { ...unlock(), approvalRef: 'a' };
    await store.put(u);
    expect(await store.get(u.cardToken)).toEqual(u);
    expect(await store.get('tok_missing')).toBeUndefined();
  });

  test('claim: same transaction twice succeeds, another fails, release frees it', async () => {
    const u = unlock();
    await store.put(u);
    expect(await store.claim(u.cardToken, 'a')).toBe(true);
    expect(await store.claim(u.cardToken, 'a')).toBe(true);
    expect(await store.claim(u.cardToken, 'b')).toBe(false);
    await store.release(u.cardToken, 'b'); // not the holder: no effect
    expect(await store.claim(u.cardToken, 'b')).toBe(false);
    await store.release(u.cardToken, 'a');
    expect(await store.claim(u.cardToken, 'b')).toBe(true);
    expect(await store.claim('tok_missing', 'a')).toBe(false);
  });

  test('50 parallel claims by different transactions: one wins', async () => {
    const u = unlock();
    await store.put(u);
    const claims = await Promise.all(Array.from({ length: 50 }, (_, i) => store.claim(u.cardToken, `t${i}`)));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  test('an unlock disappears after its TTL', async () => {
    const u = unlock();
    await store.put(u, 1);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await store.get(u.cardToken)).toBeUndefined();
  });

  test('remembers a decision by transaction id', async () => {
    const txId = randomUUID();
    expect(await store.getDecision(txId)).toBeUndefined();
    const decision = { fingerprint: 'f', result: 'DECLINED' as const, reasons: ['NO_UNLOCK'] };
    await store.putDecision(txId, decision);
    expect(await store.getDecision(txId)).toEqual(decision);
  });
});

describe('revoking an unlock', () => {
  test('ends it, and says so for one already gone', async () => {
    const u = unlock();
    await store.put(u);
    expect(await store.revoke(u.cardToken)).toBe(true);
    expect(await store.get(u.cardToken)).toBeUndefined();
    expect(await store.claim(u.cardToken, 'tx_later')).toBe(false);
    expect(await store.revoke(u.cardToken)).toBe(true);
  });

  test('leaves one that an authorization holds', async () => {
    const u = unlock();
    await store.put(u);
    await store.claim(u.cardToken, 'tx_now');
    expect(await store.revoke(u.cardToken)).toBe(false);
    expect(await store.get(u.cardToken)).toEqual(u);
    await store.release(u.cardToken, 'tx_now');
    expect(await store.revoke(u.cardToken)).toBe(true);
  });
});
