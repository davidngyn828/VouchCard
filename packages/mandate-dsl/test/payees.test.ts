import { describe, expect, test } from 'vitest';
import { evaluateMandate, generateKeyPair, mandateSchema, signMandate, type Mandate, type SpendContext } from '../src/index';
import { makeMandate } from './fixtures';

const keys = generateKeyPair();
const listed = `0x${'a1'.repeat(20)}`;
const other = `0x${'b2'.repeat(20)}`;
const run = (payee: string | undefined, mandate: Partial<Mandate>) =>
  evaluateMandate(
    signMandate(makeMandate({ escalation: { first_time_merchant: true }, ...mandate }), keys.privateKeyPem),
    keys.publicKeyPem,
    {
      now: new Date('2027-01-15T12:00:00Z'), agentDid: 'did:example:agent-1', amount: 4000n, currency: 'USD',
      channel: 'micro', spentToday: 0n, spentThisMonth: 0n, revoked: false, firstTimeMerchant: true, payee,
    } satisfies SpendContext,
  );

describe('allowed_payees', () => {
  test('a listed payee is not first-time; another still escalates', () => {
    expect(run(listed, { allowed_payees: [listed] })).toEqual({ decision: 'ALLOW', reasons: [] });
    expect(run(other, { allowed_payees: [listed] }).reasons).toEqual(['ESCALATE_FIRST_MERCHANT']);
    expect(run(undefined, { allowed_payees: [listed] }).reasons).toEqual(['ESCALATE_FIRST_MERCHANT']);
  });

  test('a mandate without the list still verifies', () => {
    expect(run(listed, {}).reasons).toEqual(['ESCALATE_FIRST_MERCHANT']);
  });

  test.each([listed.toUpperCase(), `0X${'a1'.repeat(20)}`, `0x${'a1'.repeat(19)}`, 'a1'.repeat(20), `${listed} `])(
    'the address %j is invalid',
    (address) => {
      expect(mandateSchema.safeParse(makeMandate({ allowed_payees: [address] })).success).toBe(false);
    },
  );
});
