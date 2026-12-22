import { describe, expect, test } from 'vitest';
import { evaluateMandate, generateKeyPair, signMandate, type Mandate, type Reason, type SpendContext } from '../src/index';
import { makeMandate } from './fixtures';

const keys = generateKeyPair();
const baseline: SpendContext = {
  now: new Date('2027-01-15T12:00:00Z'),
  agentDid: 'did:example:agent-1',
  amount: 100_000_000n,
  currency: 'USD',
  channel: 'card',
  mcc: '4511',
  spentToday: 0n,
  spentThisMonth: 0n,
  revoked: false,
};
const run = (ctx: Partial<SpendContext> = {}, mandate: Partial<Mandate> = {}) =>
  evaluateMandate(signMandate(makeMandate(mandate), keys.privateKeyPem), keys.publicKeyPem, { ...baseline, ...ctx });

describe('evaluateMandate', () => {
  test('allows the baseline', () => {
    expect(run()).toEqual({ decision: 'ALLOW', reasons: [] });
  });

  test.each<[Reason, Partial<SpendContext>, Partial<Mandate>]>([
    ['REVOKED', { revoked: true }, {}],
    ['EXPIRED', { now: new Date('2027-12-31T00:00:00Z') }, {}],
    ['WRONG_AGENT', { agentDid: 'did:example:other' }, {}],
    ['CURRENCY_NOT_ALLOWED', { currency: 'EUR' }, {}],
    ['INVALID_AMOUNT', { amount: 0n }, {}],
    ['MCC_BLOCKED', { mcc: '7995' }, {}],
    ['MCC_BLOCKED', {}, { allowed_mccs: ['4511'], blocked_mccs: ['4511'] }],
    ['MCC_NOT_ALLOWED', {}, { allowed_mccs: ['5411'] }],
    ['MCC_MISSING', { mcc: undefined }, {}],
    ['OVER_PER_TX', { amount: 500_000_001n }, {}],
    ['OVER_DAILY', { spentToday: 900_000_001n }, {}],
    ['OVER_MONTHLY', { spentThisMonth: 4_900_000_001n }, {}],
  ])('denies with %s', (reason, ctx, mandate) => {
    expect(run(ctx, mandate)).toEqual({ decision: 'DENY', reasons: [reason] });
  });

  test('bad signature and malformed input fail closed', () => {
    const signed = signMandate(makeMandate(), generateKeyPair().privateKeyPem);
    expect(evaluateMandate(signed, keys.publicKeyPem, baseline)).toEqual({ decision: 'DENY', reasons: ['BAD_SIGNATURE'] });
    expect(evaluateMandate({ nope: true }, keys.publicKeyPem, baseline)).toEqual({ decision: 'DENY', reasons: ['MALFORMED'] });
  });

  test.each([7995, '7995 ', ' 7995', '07995', '7995\n', 'abcd', ''])('a malformed MCC %j fails closed', (mcc) => {
    expect(run({ mcc: mcc as string })).toEqual({ decision: 'DENY', reasons: ['MALFORMED'] });
  });

  test('a non-bigint amount is denied, not thrown', () => {
    expect(run({ amount: 100 as unknown as bigint })).toEqual({ decision: 'DENY', reasons: ['MALFORMED'] });
  });

  test('limits are inclusive', () => {
    expect(run({ amount: 500_000_000n }).decision).toBe('ALLOW');
    expect(run({ spentToday: 900_000_000n }).decision).toBe('ALLOW');
    expect(run({ spentThisMonth: 4_900_000_000n }).decision).toBe('ALLOW');
  });

  test('micro under an allowlist', () => {
    const micro = { channel: 'micro' as const, mcc: undefined, amount: 4000n };
    expect(run(micro, { allowed_mccs: ['4511'] }).reasons).toEqual(['MICRO_NOT_ALLOWED']);
    expect(run(micro, { allowed_mccs: ['4511'], allow_micro: true }).decision).toBe('ALLOW');
    expect(run(micro).decision).toBe('ALLOW');
  });

  test('escalates over the threshold and for first-time merchants', () => {
    const escalation = { amount_over: '250000000', first_time_merchant: true };
    expect(run({ amount: 250_000_000n, firstTimeMerchant: false }, { escalation }).decision).toBe('ALLOW');
    expect(run({ amount: 250_000_001n, firstTimeMerchant: false }, { escalation })).toEqual({ decision: 'ESCALATE', reasons: ['ESCALATE_AMOUNT'] });
    // unknown merchant history escalates
    expect(run({}, { escalation }).reasons).toEqual(['ESCALATE_FIRST_MERCHANT']);
  });

  test('every reason is reported and deny beats escalate', () => {
    const r = run({ amount: 600_000_000n, revoked: true }, { escalation: { amount_over: '250000000' } });
    expect(r.decision).toBe('DENY');
    expect(r.reasons).toEqual(expect.arrayContaining(['REVOKED', 'OVER_PER_TX']));
  });
});
