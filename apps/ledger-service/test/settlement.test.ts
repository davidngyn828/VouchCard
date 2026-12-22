import { describe, expect, test } from 'vitest';
import { ExternalRefConflictError, InvalidRequestError, NotFoundError } from '../src/index';
import { expectReconciled, setup, USD } from './helpers';

async function world(limit = 1000n * USD, mandateOverrides = {}) {
  const s = await setup(limit);
  const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed: s.mandate(mandateOverrides) });
  const base = () => ({ orgId: s.orgId, idempotencyKey: s.key() });
  return {
    ...s,
    mandateId,
    reserve: (amount: bigint) =>
      s.ledger.reserveHold({ ...base(), mandateId, agentDid: s.agentDid, amount, currency: 'USD', mcc: '4511' }),
    hold: async (amount: bigint) =>
      (await s.ledger.reserveHold({ ...base(), mandateId, agentDid: s.agentDid, amount, currency: 'USD', mcc: '4511' })).holdId!,
    capture: (holdId: string, amount: bigint, extra: object = {}) =>
      s.ledger.captureHold({ ...base(), holdId, amount, settlementRef: s.key(), ...extra }),
    release: (holdId: string) => s.ledger.releaseHold({ ...base(), holdId }),
    repay: (amount: bigint, extra: object = {}) => s.ledger.repayBalance({ ...base(), amount, paymentRef: s.key(), ...extra }),
    force: (amount: bigint, extra: object = {}) => s.ledger.forcePost({ ...base(), amount, settlementRef: s.key(), ...extra }),
    balances: () => expectReconciled(s.ledger, s.orgId),
  };
}

const state = (available: bigint, held: bigint, receivable: bigint) => ({
  available: available * USD, held: held * USD, receivable: receivable * USD,
});

describe('settlement', () => {
  test('a partial capture releases the remainder', async () => {
    const w = await world();
    await w.capture(await w.hold(100n * USD), 82n * USD);
    expect(await w.balances()).toMatchObject(state(918n, 0n, 82n));
  });

  test('multi-capture keeps the hold open until final', async () => {
    const w = await world();
    const holdId = await w.hold(100n * USD);
    await w.capture(holdId, 40n * USD, { final: false });
    expect(await w.balances()).toMatchObject(state(900n, 60n, 40n));
    await w.capture(holdId, 30n * USD);
    expect(await w.balances()).toMatchObject(state(930n, 0n, 70n));
  });

  test('over-capture draws the excess from available', async () => {
    const w = await world();
    const result = await w.capture(await w.hold(100n * USD), 120n * USD);
    expect(result.flags).toEqual(['OVER_CAPTURE']);
    expect(await w.balances()).toMatchObject(state(880n, 0n, 120n));
  });

  test('capture after release is still recorded', async () => {
    const w = await world();
    const holdId = await w.hold(100n * USD);
    await w.release(holdId);
    expect((await w.capture(holdId, 50n * USD)).flags).toEqual(['OVER_CAPTURE']);
    expect(await w.balances()).toMatchObject(state(950n, 0n, 50n));
  });

  test('over-captured amounts count toward the daily limit', async () => {
    const w = await world(1000n * USD, { daily_limit: String(150n * USD) });
    await w.capture(await w.hold(100n * USD), 120n * USD);
    expect((await w.reserve(31n * USD)).reasons).toEqual(['OVER_DAILY']);
    expect((await w.reserve(30n * USD)).status).toBe('POSTED');
  });

  test('a force-post can take available negative and blocks new holds', async () => {
    const w = await world();
    expect((await w.force(1500n * USD)).flags).toEqual(['FORCE_POST']);
    expect(await w.balances()).toMatchObject(state(-500n, 0n, 1500n));
    expect((await w.reserve(1n * USD)).reasons).toEqual(['INSUFFICIENT_CREDIT']);
  });

  test('a force-post naming a mandate counts toward its limits', async () => {
    const w = await world(1000n * USD, { daily_limit: String(100n * USD) });
    await w.force(90n * USD, { mandateId: w.mandateId, cardRef: 'card-1' });
    expect((await w.reserve(20n * USD)).reasons).toEqual(['OVER_DAILY']);
  });

  test('repayment restores credit', async () => {
    const w = await world();
    await w.capture(await w.hold(100n * USD), 82n * USD);
    await w.repay(82n * USD);
    expect(await w.balances()).toMatchObject(state(1000n, 0n, 0n));
  });

  test('a repayment above what is owed leaves a credit balance', async () => {
    const w = await world();
    await w.capture(await w.hold(100n * USD), 82n * USD);
    expect((await w.repay(100n * USD)).status).toBe('POSTED');
    expect(await w.balances()).toMatchObject(state(1018n, 0n, -18n));
  });

  test('a redelivered settlement or payment posts once', async () => {
    const w = await world();
    const holdId = await w.hold(100n * USD);
    const capture = () => w.capture(holdId, 10n * USD, { settlementRef: 'set-1', final: false });
    expect(await capture()).toEqual(await capture());
    const force = () => w.force(5n * USD, { settlementRef: 'set-2' });
    expect(await force()).toEqual(await force());
    const repay = () => w.repay(5n * USD, { paymentRef: 'pay-1' });
    expect(await repay()).toEqual(await repay());
    expect(await w.balances()).toMatchObject(state(900n, 90n, 10n));
  });

  test('the same reference with a different amount is a conflict', async () => {
    const w = await world();
    await w.force(5n * USD, { settlementRef: 'ref' });
    await expect(w.force(6n * USD, { settlementRef: 'ref' })).rejects.toThrow(ExternalRefConflictError);
  });

  test('one reference delivered many times at once posts once', async () => {
    const w = await world();
    await Promise.all(Array.from({ length: 20 }, () => w.force(5n * USD, { settlementRef: 'burst' })));
    expect(await w.balances()).toMatchObject(state(995n, 0n, 5n));
  });

  test('releasing twice is refused, retrying one release is not', async () => {
    const w = await world();
    const holdId = await w.hold(100n * USD);
    const op = { orgId: w.orgId, idempotencyKey: 'release-1', holdId };
    const first = await w.ledger.releaseHold(op);
    expect(await w.ledger.releaseHold(op)).toEqual(first);
    await expect(w.release(holdId)).rejects.toThrow(InvalidRequestError);
  });

  test.each([0n, -1n])('amount %s is invalid everywhere', async (amount) => {
    const w = await world();
    const holdId = await w.hold(10n * USD);
    await expect(w.capture(holdId, amount)).rejects.toThrow(InvalidRequestError);
    await expect(w.repay(amount)).rejects.toThrow(InvalidRequestError);
    await expect(w.force(amount)).rejects.toThrow(InvalidRequestError);
  });

  test('an empty settlement or payment reference is invalid', async () => {
    const w = await world();
    await expect(w.force(1n, { settlementRef: '' })).rejects.toThrow(InvalidRequestError);
    await expect(w.repay(1n, { paymentRef: undefined })).rejects.toThrow(InvalidRequestError);
  });

  test("another organization's hold or mandate is not found", async () => {
    const a = await world();
    const b = await world();
    const holdId = await a.hold(10n * USD);
    await expect(b.capture(holdId, 1n)).rejects.toThrow(NotFoundError);
    await expect(b.release(holdId)).rejects.toThrow(NotFoundError);
    await expect(b.force(1n, { mandateId: a.mandateId })).rejects.toThrow(NotFoundError);
  });
});
