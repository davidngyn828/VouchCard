import { intentClearances, virtualCards, type Db } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { buildApp } from '../src/app';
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
    expect((await rows(w.orgId)).cards).toMatchObject([{ status: 'USED' }]);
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
