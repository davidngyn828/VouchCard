import { describe, expect, test } from 'vitest';
import { HoldClosedError } from '../src';
import { expectReconciled, setup, USD } from './helpers';

async function world(limit = 1000n * USD, mandate: object = {}) {
  const s = await setup(limit);
  const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed: s.mandate(mandate) });
  const reserve = (amount: bigint) =>
    s.ledger.reserveHold({ orgId: s.orgId, idempotencyKey: s.key(), mandateId, agentDid: s.agentDid, amount, currency: 'USD', mcc: '4511' });
  const owe = async (amount: bigint) => {
    const hold = await reserve(amount);
    await s.ledger.captureHold({ orgId: s.orgId, idempotencyKey: s.key(), holdId: hold.holdId!, amount, settlementRef: s.key() });
  };
  const refund = (amount: bigint, refundRef: string = s.key(), idempotencyKey: string = s.key()) =>
    s.ledger.refund({ orgId: s.orgId, idempotencyKey, amount, refundRef });
  const release = (holdId: string, amount?: bigint) =>
    s.ledger.releaseHold({ orgId: s.orgId, idempotencyKey: s.key(), holdId, amount });
  const balances = () => expectReconciled(s.ledger, s.orgId);
  return { ...s, reserve, owe, refund, release, balances };
}

describe('refunds', () => {
  test('a refund above what is owed leaves a credit balance', async () => {
    const w = await world();
    await w.owe(100n * USD);
    expect((await w.refund(150n * USD)).status).toBe('POSTED');
    expect(await w.balances()).toMatchObject({ receivable: -50n * USD, available: 1050n * USD });
  });

  test('a refund does not restore the daily budget', async () => {
    const w = await world(1000n * USD, { max_per_tx: String(100n * USD), daily_limit: String(100n * USD) });
    await w.owe(100n * USD);
    await w.refund(100n * USD);
    expect((await w.reserve(1n * USD)).status).toBe('REJECTED');
  });

  test('the same refund reference posts once', async () => {
    const w = await world();
    await w.owe(100n * USD);
    const first = await w.refund(40n * USD, 'r-1');
    expect(await w.refund(40n * USD, 'r-1')).toEqual(first);
    expect((await w.balances()).receivable).toBe(60n * USD);
  });
});

describe('partial release', () => {
  test('keeps the hold open', async () => {
    const w = await world();
    const { holdId } = await w.reserve(100n * USD);
    await w.release(holdId!, 30n * USD);
    expect((await w.balances()).held).toBe(70n * USD);
    await w.release(holdId!, 70n * USD);
    expect((await w.balances()).held).toBe(0n);
  });

  test('releasing more than remains releases what remains and closes', async () => {
    const w = await world();
    const { holdId } = await w.reserve(100n * USD);
    await w.release(holdId!, 500n * USD);
    expect((await w.balances()).held).toBe(0n);
    await expect(w.release(holdId!)).rejects.toThrow(HoldClosedError);
  });
});
