import { ledgerTransactions } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { IdempotencyConflictError, InvalidRequestError, NotFoundError } from '../src/index';
import { db, expectReconciled, setup, USD } from './helpers';

const rows = (orgId: string) => db.select().from(ledgerTransactions).where(eq(ledgerTransactions.orgId, orgId));

describe('credit line', () => {
  test('opens, raises and lowers', async () => {
    const { ledger, orgId, key } = await setup(1000n * USD);
    expect((await expectReconciled(ledger, orgId)).available).toBe(1000n * USD);
    await ledger.setCreditLimit({ orgId, idempotencyKey: key(), limit: 2000n * USD });
    await ledger.setCreditLimit({ orgId, idempotencyKey: key(), limit: 500n * USD });
    expect(await expectReconciled(ledger, orgId)).toEqual({ limit: 500n * USD, available: 500n * USD, held: 0n, receivable: 0n });
  });

  test('same key and request returns the original result', async () => {
    const { ledger, orgId } = await setup();
    const op = { orgId, idempotencyKey: 'raise', limit: 2000n * USD };
    const first = await ledger.setCreditLimit(op);
    expect(await ledger.setCreditLimit(op)).toEqual(first);
    expect(await rows(orgId)).toHaveLength(2);
  });

  test('same key, different request is a conflict', async () => {
    const { ledger, orgId } = await setup();
    await ledger.setCreditLimit({ orgId, idempotencyKey: 'k', limit: 2000n * USD });
    await expect(ledger.setCreditLimit({ orgId, idempotencyKey: 'k', limit: 3000n * USD })).rejects.toThrow(IdempotencyConflictError);
  });

  test('two organizations may use the same key', async () => {
    const a = await setup();
    const b = await setup();
    for (const s of [a, b]) {
      expect((await s.ledger.setCreditLimit({ orgId: s.orgId, idempotencyKey: 'shared', limit: 1n })).status).toBe('POSTED');
    }
  });

  test('20 parallel calls with one key have one effect', async () => {
    const { ledger, orgId } = await setup();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => ledger.setCreditLimit({ orgId, idempotencyKey: 'p', limit: 2000n * USD })),
    );
    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(await rows(orgId)).toHaveLength(2);
    expect((await expectReconciled(ledger, orgId)).limit).toBe(2000n * USD);
  });

  test.each([-1n, 10n ** 18n + 1n])('limit %s is invalid', async (limit) => {
    const { ledger, orgId, key } = await setup();
    await expect(ledger.setCreditLimit({ orgId, idempotencyKey: key(), limit })).rejects.toThrow(InvalidRequestError);
  });

  test('an organization without a line has no balances', async () => {
    const { ledger } = await setup();
    const orgId = await ledger.createOrganization({ name: 'empty' });
    await expect(ledger.getBalances(orgId)).rejects.toThrow(NotFoundError);
  });
});
