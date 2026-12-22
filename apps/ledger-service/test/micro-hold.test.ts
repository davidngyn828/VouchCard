import type { Mandate } from '@vouchcard/mandate-dsl';
import { describe, expect, test } from 'vitest';
import { IdempotencyConflictError } from '../src/index';
import { expectReconciled, setup, USD } from './helpers';

const payee = `0x${'a1'.repeat(20)}`;

async function micro(overrides: Partial<Mandate> = {}, limit = 1000n * USD) {
  const s = await setup(limit);
  const mandate = s.mandate(overrides);
  await s.ledger.registerMandate({ orgId: s.orgId, signed: mandate });
  const op = (amount: bigint, extra: object = {}) => ({
    orgId: s.orgId, idempotencyKey: s.key(), mandateId: mandate.mandate.mandate_id,
    agentDid: s.agentDid, amount, currency: 'USD', payee, ...extra,
  });
  return { ...s, op };
}

describe('reserveMicroHold', () => {
  test('holds and counts against the daily limit', async () => {
    const s = await micro({ daily_limit: '10000' });
    const op = s.op(6000n);
    const first = await s.ledger.reserveMicroHold(op);
    expect(first).toMatchObject({ status: 'POSTED', holdId: expect.any(String) });
    expect(await s.ledger.reserveMicroHold(op)).toEqual(first);
    expect(await expectReconciled(s.ledger, s.orgId)).toMatchObject({ held: 6000n, receivable: 0n });
    expect(await s.ledger.reserveMicroHold(s.op(4001n))).toMatchObject({ status: 'REJECTED', reasons: ['OVER_DAILY'] });
  });

  test.each<[string, Partial<Mandate>, bigint]>([
    ['MICRO_NOT_ALLOWED', { allowed_mccs: ['4511'] }, 1000n * USD],
    ['OVER_PER_TX', { max_per_tx: '3999' }, 1000n * USD],
    ['OVER_DAILY', { daily_limit: '3999' }, 1000n * USD],
    ['INSUFFICIENT_CREDIT', {}, 3999n],
  ])('rejects %s', async (reason, overrides, limit) => {
    const s = await micro(overrides, limit);
    const result = await s.ledger.reserveMicroHold(s.op(4000n));
    expect(result).toMatchObject({ status: 'REJECTED', reasons: [reason] });
    expect(result.holdId).toBeUndefined();
    expect((await expectReconciled(s.ledger, s.orgId)).held).toBe(0n);
  });

  test('escalation without approval writes nothing; a listed payee needs none', async () => {
    const s = await micro({ escalation: { first_time_merchant: true }, allowed_payees: [payee] });
    const other = s.op(4000n, { payee: `0x${'b2'.repeat(20)}`, firstTimeMerchant: true });
    expect(await s.ledger.reserveMicroHold(other)).toEqual({
      status: 'ESCALATION_REQUIRED', reasons: ['ESCALATE_FIRST_MERCHANT'], flags: [],
    });
    expect(await s.ledger.findOperation({ orgId: s.orgId, idempotencyKey: other.idempotencyKey })).toBeUndefined();
    expect(await s.ledger.reserveMicroHold(s.op(4000n, { firstTimeMerchant: true }))).toMatchObject({ status: 'POSTED' });
  });

  test('the payee is part of the request', async () => {
    const s = await micro();
    const op = s.op(4000n);
    await s.ledger.reserveMicroHold(op);
    await expect(s.ledger.reserveMicroHold({ ...op, payee: `0x${'b2'.repeat(20)}` })).rejects.toThrow(IdempotencyConflictError);
  });

  test('20 concurrent micro holds cannot pass the daily limit', async () => {
    const s = await micro({ daily_limit: '20000' });
    const results = await Promise.all(Array.from({ length: 20 }, () => s.ledger.reserveMicroHold(s.op(4000n))));
    expect(results.filter((r) => r.status === 'POSTED')).toHaveLength(5);
    expect((await expectReconciled(s.ledger, s.orgId)).held).toBe(20_000n);
  });
});
