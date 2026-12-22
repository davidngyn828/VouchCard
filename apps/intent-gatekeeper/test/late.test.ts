import { intentClearances, virtualCards, type Db } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { buildApp } from '../src/app';
import { issue } from '../src/issue';
import { call, db, store, world } from './helpers';

const rows = async (orgId: string) => ({
  clearance: (await db.select().from(intentClearances).where(eq(intentClearances.orgId, orgId)))[0]!,
  cards: await db.select().from(virtualCards).where(eq(virtualCards.orgId, orgId)),
});

/** Commits the update that marks a clearance approved, then loses the answer. */
const losingApproval = (real: Db): Db => new Proxy(real, {
  get(target, name) {
    if (name !== 'update') return Reflect.get(target, name);
    return (table: typeof intentClearances) => ({
      set(values: { status?: string }) {
        const query = target.update(table).set(values as never);
        if (values.status !== 'APPROVED') return query;
        return {
          where: (condition: never) => ({
            returning: async () => {
              await query.where(condition).returning();
              throw new Error('the answer was lost');
            },
          }),
        };
      },
    });
  },
});

describe('a request that finishes late', () => {
  test('a request that finishes after it was given up cannot approve', async () => {
    const w = await world();
    w.verifier.answer = async () => {
      await db.update(intentClearances).set({ status: 'DENIED', reasons: ['INTERRUPTED'] })
        .where(eq(intentClearances.orgId, w.orgId));
      return { verdict: 'MATCH', flags: [], reason: 'ok' };
    };
    const response = await w.clear();
    expect(response.json()).toMatchObject({ status: 'DENIED', reasons: ['INTERRUPTED'] });
    expect(response.json().cardToken).toBeUndefined();
    const after = await rows(w.orgId);
    expect(after.clearance).toMatchObject({ status: 'DENIED', reasons: ['INTERRUPTED'] });
    expect(after.cards.filter((card) => card.status === 'ACTIVE')).toEqual([]);
  });

  test('a request given up just before its card is made gets none', async () => {
    const w = await world();
    w.verifier.answer = async () => ({ verdict: 'UNSURE', flags: [], reason: 'unsure' });
    await w.clear();
    const { clearance } = await rows(w.orgId);
    await db.update(intentClearances).set({ status: 'DENIED', reasons: ['INTERRUPTED'] })
      .where(eq(intentClearances.orgId, w.orgId));
    // The request still holds the row as it last saw it: being processed.
    const answer = await issue(
      { db, ledger: createLedger({ db }), store, verifier: { verify: async () => ({ verdict: 'MATCH', flags: [], reason: 'ok' }) } },
      { ...clearance, status: 'PROCESSING' }, 'did:example:late',
    );
    expect(answer).toMatchObject({ status: 'DENIED', reasons: ['INTERRUPTED'] });
    expect((await rows(w.orgId)).cards).toEqual([]);
  });

  test('a request given up after its card was made loses the card', async () => {
    const w = await world();
    const app = buildApp({
      db, ledger: createLedger({ db }),
      store: {
        ...store,
        put: async (unlock, ttl) => {
          await db.update(intentClearances).set({ status: 'DENIED', reasons: ['INTERRUPTED'] })
            .where(eq(intentClearances.orgId, w.orgId));
          await store.put(unlock, ttl);
        },
      },
      verifier: { verify: async () => ({ verdict: 'MATCH', flags: [], reason: 'ok' }) },
    });
    const response = await call(app, 'POST', '/v1/intents/clear', w.request(), w.agent);
    expect(response.json()).toMatchObject({ status: 'DENIED', reasons: ['INTERRUPTED'] });
    expect(response.json().cardToken).toBeUndefined();
    const { cards } = await rows(w.orgId);
    expect(cards).toMatchObject([{ status: 'USED' }]);
    expect(await store.get(cards[0]!.token)).toBeUndefined();
  });

  test('an approval whose saved answer is lost keeps its card', async () => {
    const w = await world();
    const app = buildApp({
      db: losingApproval(db), ledger: createLedger({ db }), store,
      verifier: { verify: async () => ({ verdict: 'MATCH', flags: [], reason: 'ok' }) },
    });
    const response = await call(app, 'POST', '/v1/intents/clear', w.request(), w.agent);
    expect(response.statusCode).toBe(500);
    const after = await rows(w.orgId);
    expect(after.clearance.status).toBe('APPROVED');
    expect(after.cards).toMatchObject([{ status: 'ACTIVE' }]);
  });
});

/** Refuses the update that would mark a clearance approved, so the request fails with its card made. */
const failingApproval = (real: Db): Db => new Proxy(real, {
  get(target, name) {
    if (name !== 'update') return Reflect.get(target, name);
    return (table: typeof intentClearances) => ({
      set(values: { status?: string }) {
        if (values.status === 'APPROVED') throw new Error('refused');
        return target.update(table).set(values as never);
      },
    });
  },
});

describe('a request denied after its card was made', () => {
  const matching = { verify: async () => ({ verdict: 'MATCH' as const, flags: [], reason: 'ok' }) };
  const closed = async (orgId: string) => {
    const { cards } = await rows(orgId);
    expect(cards).toMatchObject([{ status: 'USED' }]);
    expect(await store.get(cards[0]!.token)).toBeUndefined();
  };

  test('because the unlock could not be confirmed, loses card and unlock', async () => {
    const w = await world();
    const app = buildApp({
      db, ledger: createLedger({ db }), verifier: matching,
      // Stored, and the answer lost.
      store: { ...store, put: async (unlock, ttl) => { await store.put(unlock, ttl); throw new Error('lost'); } },
    });
    const response = await call(app, 'POST', '/v1/intents/clear', w.request(), w.agent);
    expect(response.json()).toMatchObject({ status: 'DENIED', reasons: ['UNLOCK_UNAVAILABLE'] });
    await closed(w.orgId);
  });

  test('because the request failed, loses card and unlock', async () => {
    const w = await world();
    const app = buildApp({ db: failingApproval(db), ledger: createLedger({ db }), verifier: matching, store });
    const response = await call(app, 'POST', '/v1/intents/clear', w.request(), w.agent);
    expect(response.statusCode).toBe(500);
    expect((await rows(w.orgId)).clearance).toMatchObject({ status: 'DENIED', reasons: ['INTERNAL_ERROR'] });
    await closed(w.orgId);
  });
});
