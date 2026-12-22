import { createDb, creditBalances } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { issueOrgStatements, issueStatements } from '../src/index';
import { at, db, USD, world } from './helpers';

const months = async (w: Awaited<ReturnType<typeof world>>) => (await w.all()).map((s) => s.month);

describe('issuing statements', () => {
  test('a month of charges, refunds and repayments', async () => {
    const w = await world();
    await w.charge('2025-01-05', 500n * USD);
    await w.refund('2025-01-10', 20n * USD);
    await w.repay('2025-01-20', 100n * USD);
    await w.charge('2025-02-03', 7n * USD);
    expect(await w.issue('2025-03-01')).toBe(2);
    const [january, february] = await w.all();
    expect(january).toMatchObject({ month: '2025-01', openingMicros: 0n, closingMicros: 380n * USD, amountDueMicros: 380n * USD });
    expect((await w.lines(january!.id)).map((l) => [l.kind, l.amountMicros])).toEqual(
      [['OTHER', 500n * USD], ['REFUND', -20n * USD], ['REPAYMENT', -100n * USD]],
    );
    expect(february).toMatchObject({ month: '2025-02', openingMicros: 380n * USD, closingMicros: 387n * USD });
    expect(await w.expectReconciled()).toEqual({ billed: 4, closing: 387n * USD, receivable: 387n * USD });
  });

  test('nothing is issued for a month that has not ended', async () => {
    const w = await world();
    await w.charge('2025-01-05', USD);
    expect(await w.issue('2025-01-31T23:59:59.999Z')).toBe(0);
    expect(await w.issue('2025-02-01T00:00:00.000Z')).toBe(1);
  });

  test('midnight on the 1st belongs to the new month', async () => {
    const w = await world();
    await w.charge('2025-01-31T23:59:59.999Z', 1n * USD);
    await w.charge('2025-02-01T00:00:00.000Z', 2n * USD);
    await w.issue('2025-03-01');
    expect((await w.all()).map((s) => [s.month, s.closingMicros])).toEqual([['2025-01', USD], ['2025-02', 3n * USD]]);
  });

  test('a late-recorded charge goes on the next statement, once', async () => {
    const w = await world();
    await w.charge('2025-01-05', 10n * USD);
    await w.issue('2025-02-02');
    await w.charge('2025-01-30', 3n * USD);
    await w.issue('2025-03-02');
    await w.issue('2025-04-02');
    const [january, february, march] = await w.all();
    expect(january!.closingMicros).toBe(10n * USD);
    expect((await w.lines(february!.id)).map((l) => l.amountMicros)).toEqual([3n * USD]);
    expect(await w.lines(march!.id)).toEqual([]);
    expect(await w.expectReconciled()).toMatchObject({ billed: 2, closing: 13n * USD });
  });

  test('missed months are issued in order; nothing owed and no lines is skipped', async () => {
    const w = await world();
    await w.charge('2025-01-05', 10n * USD);
    await w.repay('2025-01-06', 10n * USD);
    await w.charge('2025-04-05', 5n * USD);
    expect(await w.issue('2025-07-01')).toBe(4);
    expect(await months(w)).toEqual(['2025-01', '2025-04', '2025-05', '2025-06']);
  });

  test('a settled, idle organization is not locked again for the months it skips', async () => {
    const w = await world();
    await w.charge('2025-01-05', USD);
    await w.repay('2025-01-06', USD);
    expect(await w.issue('2025-02-01')).toBe(1);
    const impatient = createDb(TEST_APP_URL, 2, { lock_timeout: 300 });
    try {
      // Card authorizations need this lock; a run with nothing to bill must not ask for it.
      await db.transaction(async (tx) => {
        await tx.select().from(creditBalances).where(eq(creditBalances.orgId, w.orgId)).for('update');
        expect(await issueOrgStatements(impatient.db, w.orgId, at('2025-09-01'))).toBe(0);
      });
    } finally {
      await impatient.close();
    }
    await w.charge('2025-08-05', USD);
    expect(await w.issue('2025-09-01')).toBe(1);
    expect(await months(w)).toEqual(['2025-01', '2025-08']);
  });

  test('an organization with no charges gets no statement', async () => {
    const w = await world();
    expect(await w.issue('2025-07-01')).toBe(0);
  });

  test('running twice, and 10 at once, issues each month once', async () => {
    const w = await world();
    await w.charge('2025-01-05', 10n * USD);
    await w.charge('2025-02-05', 10n * USD);
    const counts = await Promise.all(Array.from({ length: 10 }, () => w.issue('2025-03-02')));
    expect(counts.reduce((a, b) => a + b)).toBe(2);
    expect(await w.issue('2025-03-02')).toBe(0);
    expect(await w.expectReconciled()).toMatchObject({ billed: 2, closing: 20n * USD });
  });

  test('amount due drops the fraction of a cent, which carries', async () => {
    const w = await world();
    await w.charge('2025-01-05', 1_004_000n);
    await w.issue('2025-02-01');
    await w.repay('2025-02-02', 1_000_000n);
    await w.charge('2025-02-05', 6_000n);
    await w.issue('2025-03-01');
    expect((await w.all()).map((s) => [s.closingMicros, s.amountDueMicros])).toEqual([[1_004_000n, 1_000_000n], [10_000n, 10_000n]]);
  });

  test('a balance under one cent, or in the customer’s favour, has nothing due', async () => {
    const w = await world();
    await w.charge('2025-01-05', 4_000n);
    await w.issue('2025-02-01');
    await w.repay('2025-02-02', USD);
    await w.issue('2025-03-01');
    const [january, february] = await w.all();
    expect(january).toMatchObject({ closingMicros: 4_000n, amountDueMicros: 0n });
    expect(february).toMatchObject({ openingMicros: 4_000n, closingMicros: -996_000n, amountDueMicros: 0n });
    expect(await w.status('2025-01', '2025-09-01')).toEqual({ status: 'PAID', paidAt: null });
  });

  test('due on the 15th, or 14 days after a late issue', async () => {
    const w = await world();
    await w.charge('2025-01-05', USD);
    await w.charge('2025-02-05', USD);
    await w.issue('2025-02-01');
    await w.issue('2025-05-20T08:00:00Z');
    const [january, february] = await w.all();
    expect(january!.dueAt.toISOString()).toBe('2025-02-15T23:59:59.999Z');
    expect(february!.dueAt.toISOString()).toBe('2025-06-03T23:59:59.999Z');
    expect(february!.issuedAt).toEqual(at('2025-05-20T08:00:00Z'));
  });

  test('card and x402 lines name the merchant and the paid address, never a token', async () => {
    const w = await world();
    const described = await w.cardEvent('ACME*STORE 42');
    const undescribed = await w.cardEvent('');
    await w.charge('2025-01-05', 3n * USD, described.ref);
    await w.charge('2025-01-06', 4n * USD, undescribed.ref);
    const refunded = await w.cardEvent('ACME*STORE 42');
    await w.refund('2025-01-07', USD, refunded.ref);
    const payTo = await w.x402('2025-01-08', 4_000n);
    await w.repay('2025-01-09', USD, 'bank:wire-77');
    await w.issue('2025-02-01');
    const [january] = await w.all();
    const lines = await w.lines(january!.id);
    expect(lines.map((l) => [l.kind, l.description])).toEqual([
      ['CARD', 'ACME*STORE 42'], ['CARD', 'ACME SUPPLIES'], ['REFUND', 'ACME*STORE 42'], ['X402', payTo], ['REPAYMENT', 'wire-77'],
    ]);
    expect(lines.some((l) => l.description.includes('tok_'))).toBe(false);
  });

  test('every organization with a credit line is issued', async () => {
    const [a, b] = [await world(), await world()];
    await a.charge('2025-01-05', USD);
    await b.charge('2025-01-05', USD);
    const result = await issueStatements(db, at('2025-02-01'));
    expect(result.issued).toBeGreaterThanOrEqual(2);
    expect(await months(a)).toEqual(['2025-01']);
    expect(await months(b)).toEqual(['2025-01']);
  });
});
