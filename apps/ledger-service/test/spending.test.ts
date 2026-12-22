import { agentIdentities } from '@vouchcard/db';
import type { Mandate } from '@vouchcard/mandate-dsl';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { IdempotencyConflictError, InvalidRequestError, NotFoundError } from '../src/index';
import { db, expectReconciled, setup, USD } from './helpers';

/** Organization with one registered mandate and shortcuts to spend against it. */
async function spender(overrides: Partial<Mandate> = {}, limit = 1000n * USD, now?: () => Date) {
  const s = await setup(limit, now);
  const signed = s.mandate(overrides);
  const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed });
  const op = (amount: bigint, extra: object = {}) => ({
    orgId: s.orgId, idempotencyKey: s.key(), mandateId, agentDid: s.agentDid, amount, currency: 'USD', ...extra,
  });
  return {
    ...s,
    mandateId,
    op,
    reserve: (amount: bigint, extra: object = {}) => s.ledger.reserveHold({ ...op(amount, extra), mcc: '4511' }),
    micro: (amount: bigint, extra: object = {}) => s.ledger.microDebit(op(amount, extra)),
  };
}

const fifty = <T>(fn: () => Promise<T>) => Promise.all(Array.from({ length: 50 }, fn));

describe('holds and micro debits', () => {
  test('50 parallel $100 holds on $1000: exactly 10 post', async () => {
    const s = await spender();
    const results = await fifty(() => s.reserve(100n * USD));
    expect(results.filter((r) => r.status === 'POSTED')).toHaveLength(10);
    expect(results.filter((r) => r.reasons.includes('INSUFFICIENT_CREDIT'))).toHaveLength(40);
    expect(await expectReconciled(s.ledger, s.orgId)).toEqual({
      limit: 1000n * USD, available: 0n, held: 1000n * USD, receivable: 0n,
    });
  });

  test('50 parallel holds cannot exceed a $300 daily limit', async () => {
    const s = await spender({ daily_limit: String(300n * USD) });
    const results = await fifty(() => s.reserve(100n * USD));
    expect(results.filter((r) => r.status === 'POSTED')).toHaveLength(3);
    expect(results.filter((r) => r.reasons.includes('OVER_DAILY'))).toHaveLength(47);
    expect((await expectReconciled(s.ledger, s.orgId)).held).toBe(300n * USD);
  });

  test('a declined hold stays declined after the limit rises', async () => {
    const s = await spender({}, 50n * USD);
    const op = { ...s.op(100n * USD), mcc: '4511' };
    const first = await s.ledger.reserveHold(op);
    expect(first.status).toBe('REJECTED');
    await s.ledger.setCreditLimit({ orgId: s.orgId, idempotencyKey: s.key(), limit: 1000n * USD });
    expect(await s.ledger.reserveHold(op)).toEqual(first);
  });

  test('escalation writes nothing and the same key succeeds with an approval', async () => {
    const s = await spender({ escalation: { amount_over: String(50n * USD) } });
    const op = { ...s.op(100n * USD), mcc: '4511' };
    expect(await s.ledger.reserveHold(op)).toEqual({ status: 'ESCALATION_REQUIRED', reasons: ['ESCALATE_AMOUNT'], flags: [] });
    const approved = await s.ledger.reserveHold({ ...op, approvalRef: 'approval-1' });
    expect(approved.status).toBe('POSTED');
    expect(approved.holdId).toBeDefined();
  });

  test('a sub-cent micro debit moves 4000 micros to receivable', async () => {
    const s = await spender();
    expect((await s.micro(4000n)).status).toBe('POSTED');
    expect(await expectReconciled(s.ledger, s.orgId)).toMatchObject({ receivable: 4000n, available: 1000n * USD - 4000n });
  });

  test('micro debits count toward the daily limit', async () => {
    const s = await spender({ daily_limit: String(1n * USD) });
    await s.micro(600_000n);
    expect((await s.micro(600_000n)).reasons).toEqual(['OVER_DAILY']);
  });

  test('a suspended agent is rejected', async () => {
    const s = await spender();
    await db.update(agentIdentities).set({ status: 'SUSPENDED' }).where(eq(agentIdentities.did, s.agentDid));
    expect((await s.reserve(1n * USD)).reasons).toEqual(['AGENT_SUSPENDED']);
  });

  test('a setCreditLimit key cannot be reused for a hold', async () => {
    const s = await spender();
    await s.ledger.setCreditLimit({ orgId: s.orgId, idempotencyKey: 'used', limit: 2000n * USD });
    await expect(s.reserve(1n * USD, { idempotencyKey: 'used' })).rejects.toThrow(IdempotencyConflictError);
  });

  test.each([0n, -1n])('amount %s is invalid', async (amount) => {
    const s = await spender();
    await expect(s.reserve(amount)).rejects.toThrow(InvalidRequestError);
    await expect(s.micro(amount)).rejects.toThrow(InvalidRequestError);
  });

  test("another organization's mandate is not found", async () => {
    const a = await spender();
    const b = await spender();
    await expect(b.reserve(1n * USD, { mandateId: a.mandateId })).rejects.toThrow(NotFoundError);
  });

  test('a replacement inherits spend and the old mandate is refused', async () => {
    const s = await spender({ daily_limit: String(300n * USD) });
    await s.reserve(200n * USD);
    const next = s.mandate({ daily_limit: String(300n * USD), supersedes: s.mandateId });
    const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed: next });
    expect((await s.reserve(200n * USD, { mandateId })).reasons).toEqual(['OVER_DAILY']);
    expect((await s.reserve(1n * USD)).reasons).toContain('REVOKED');
  });

  test('a micro debit straddling midnight is dated as it was checked', async () => {
    const ticks: Date[] = [];
    let clock = new Date('2027-03-10T12:00:00Z');
    const s = await spender({ daily_limit: String(100n * USD) }, 1000n * USD, () => ticks.shift() ?? clock);
    ticks.push(new Date('2027-03-10T23:59:59.999Z'));
    clock = new Date('2027-03-11T00:00:00.000Z');
    expect((await s.micro(100n * USD)).status).toBe('POSTED');
    expect((await s.micro(100n * USD)).status).toBe('POSTED'); // the new day's budget is intact
  });

  test('spend resets at UTC midnight and at month start', async () => {
    let clock = new Date('2027-01-30T23:59:59Z');
    const s = await spender(
      { daily_limit: String(100n * USD), monthly_cap: String(200n * USD) },
      1000n * USD,
      () => clock,
    );
    expect((await s.reserve(100n * USD)).status).toBe('POSTED');
    expect((await s.reserve(1n * USD)).reasons).toEqual(['OVER_DAILY']);
    clock = new Date('2027-01-31T00:00:00Z');
    expect((await s.reserve(100n * USD)).status).toBe('POSTED'); // new day, same month
    clock = new Date('2027-01-31T23:59:59Z');
    expect((await s.reserve(1n * USD)).reasons).toEqual(['OVER_DAILY', 'OVER_MONTHLY']);
    clock = new Date('2027-02-01T00:00:00Z');
    expect((await s.reserve(100n * USD)).status).toBe('POSTED'); // new month
  });
});
