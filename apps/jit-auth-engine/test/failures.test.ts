import { cardTransactions } from '@vouchcard/db';
import { hashRequest } from '@vouchcard/mandate-dsl';
import { simulatedIssuer } from '@vouchcard/rail-adapters';
import { virtualCards } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { Deps } from '../src/app';
import { redis, USD, world } from './helpers';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const boom = () => Promise.reject(new Error('boom'));

/** The real database, with something done just before the AUTHORIZED update. */
const beforeAuthorized = (db: Deps['db'], action: () => Promise<unknown>): Deps['db'] =>
  new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'update') return Reflect.get(target, property, receiver);
      return (table: never) => {
        const builder = target.update(table);
        return {
          set(values: { state?: string }) {
            const real = builder.set(values as never);
            if (values.state !== 'AUTHORIZED') return real;
            return { where: (w: never) => ({ returning: async (r: never) => { await action(); return real.where(w).returning(r); } }) };
          },
        };
      };
    },
  });

const faults: [string, (d: Deps) => Partial<Deps>][] = [
  ['the ledger throws after the hold commits', (d) => ({
    ledger: { ...d.ledger, reserveHold: async (op) => { await d.ledger.reserveHold(op); return boom(); } },
  })],
  ['the AUTHORIZED update throws', (d) => ({ db: beforeAuthorized(d.db, boom) })],
  ['redis is down at claim', (d) => ({ store: { ...d.store, claim: boom } })],
  ['redis is down at read', (d) => ({ store: { ...d.store, get: boom, getDecision: boom } })],
  ['the hold is slower than the deadline', (d) => ({
    deadlineMs: 100,
    ledger: { ...d.ledger, reserveHold: async (op) => { await sleep(250); return d.ledger.reserveHold(op); } },
  })],
  ['the final update is slower than the deadline', (d) => ({ deadlineMs: 100, db: beforeAuthorized(d.db, () => sleep(250)) })],
];

describe('failures decline and leave no hold', () => {
  test.each(faults)('%s', async (_name, fault) => {
    const w = await world({ deps: fault });
    const { token } = await w.cleared();
    expect((await w.auth(w.payload(token))).result).toBe('DECLINED');
    await sleep(500); // let abandoned work finish
    expect((await w.balances()).held).toBe(0n);
    expect((await w.txRows()).filter((t) => t.state !== 'DECLINED')).toHaveLength(0);
  });

  test('a failed release is finished by the retry', async () => {
    let failures = 1;
    const w = await world({
      deps: (d) => ({
        ledger: {
          ...d.ledger,
          reserveHold: async (op) => { await d.ledger.reserveHold(op); return boom(); },
          releaseHold: async (op) => (failures-- > 0 ? boom() : d.ledger.releaseHold(op)),
        },
      }),
    });
    const { token } = await w.cleared();
    const body = w.payload(token);
    expect((await w.auth(body)).result).toBe('DECLINED');
    expect((await w.balances()).held).toBe(412n * USD);
    expect((await w.auth(body)).result).toBe('DECLINED');
    expect((await w.balances()).held).toBe(0n);
  });

  test('a retry after a crash between hold and record releases and declines', async () => {
    const w = await world();
    const { token, clearanceId } = await w.cleared();
    const body = w.payload(token);
    const parsed = simulatedIssuer.parseAuthorization(body)!;
    const hold = await w.ledger.reserveHold({
      orgId: w.orgId, idempotencyKey: `auth:simulated:${parsed.transactionId}`, mandateId: w.mandateId,
      agentDid: w.did, amount: 412n * USD, currency: 'USD', mcc: '5734', clearanceId,
    });
    const { db, store } = await import('./helpers');
    await db.insert(cardTransactions).values({
      orgId: w.orgId, cardId: (await store.get(token))!.cardId, clearanceId, issuerProvider: 'simulated',
      issuerTxId: parsed.transactionId, state: 'PENDING', fingerprint: hashRequest(parsed.raw), mcc: '5734',
      merchantDescriptor: 'ACME', amountMicros: 412n * USD, payload: parsed.raw,
    });
    expect(hold.status).toBe('POSTED');
    expect(await w.auth(body)).toEqual({ result: 'DECLINED', reasons: ['INTERRUPTED'] });
    expect((await w.balances()).held).toBe(0n);
  });

  test('redis losing the unlock after clearance declines', async () => {
    const w = await world();
    const { token } = await w.cleared();
    await redis.del(`vouch:unlock:${token}`);
    expect((await w.auth(w.payload(token))).reasons).toEqual(['NO_UNLOCK']);
    expect(await w.holdRows()).toHaveLength(0);
  });

  test('a lost claim cannot create a second hold', async () => {
    const w = await world();
    const { token } = await w.cleared();
    expect((await w.auth(w.payload(token))).result).toBe('APPROVED');
    await redis.hdel(`vouch:unlock:${token}`, 'claimedBy');
    // Reopen the card too, so the ledger's own guard is what is being tested.
    const { db } = await import('./helpers');
    await db.update(virtualCards).set({ status: 'ACTIVE' }).where(eq(virtualCards.token, token));
    expect((await w.auth(w.payload(token))).reasons).toEqual(['CLEARANCE_ALREADY_USED']);
    expect((await w.balances()).held).toBe(412n * USD);
  });

  test('a database that is down declines', async () => {
    const w = await world({ deps: () => ({ db: { select: () => { throw new Error('db down'); } } as never }) });
    const { token } = await w.cleared();
    expect((await w.auth(w.payload(token))).result).toBe('DECLINED');
    expect(await w.holdRows()).toHaveLength(0);
  });

  test('a cache write failure after AUTHORIZED still approves', async () => {
    const w = await world({ deps: (d) => ({ store: { ...d.store, putDecision: boom } }) });
    const { token } = await w.cleared();
    expect((await w.auth(w.payload(token))).result).toBe('APPROVED');
    expect((await w.balances()).held).toBe(412n * USD);
  });
});
