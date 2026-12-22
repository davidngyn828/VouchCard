import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { InvalidRequestError, NotFoundError } from '../src/index';
import { setup } from './helpers';

describe('clean errors at the boundary', () => {
  test('two organizations registering one mandate id at once get InvalidRequestError, not a database error', async () => {
    const a = await setup();
    const b = await setup();
    for (let i = 0; i < 10; i++) {
      const mandate_id = randomUUID();
      const results = await Promise.allSettled(
        [a, b].map((s) => s.ledger.registerMandate({ orgId: s.orgId, signed: s.mandate({ mandate_id }) })),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(failed.reason).toBeInstanceOf(InvalidRequestError);
    }
  });

  test('a malformed id is an InvalidRequestError on every call that takes one', async () => {
    const { ledger, orgId, agentDid, key } = await setup();
    const bad = 'not-a-uuid';
    const base = () => ({ orgId, idempotencyKey: key() });
    const spend = { agentDid, amount: 1n, currency: 'USD' };
    const calls: [string, () => Promise<unknown>][] = [
      ['capture hold', () => ledger.captureHold({ ...base(), holdId: bad, amount: 1n, settlementRef: 'r' })],
      ['release hold', () => ledger.releaseHold({ ...base(), holdId: bad })],
      ['reserve mandate', () => ledger.reserveHold({ ...base(), ...spend, mandateId: bad, mcc: '4511' })],
      ['micro mandate', () => ledger.microDebit({ ...base(), ...spend, mandateId: bad })],
      ['force mandate', () => ledger.forcePost({ ...base(), amount: 1n, settlementRef: 'f', mandateId: bad })],
      ['revoke mandate', () => ledger.revokeMandate({ orgId, mandateId: bad })],
      ['balances org', () => ledger.getBalances(bad)],
      ['totals org', () => ledger.entryTotals(bad)],
      ['limit org', () => ledger.setCreditLimit({ orgId: bad, idempotencyKey: key(), limit: 1n })],
      ['missing org', () => ledger.getBalances(undefined as unknown as string)],
      ['principal id', () => ledger.addPrincipalKey({ orgId, principalId: bad, publicKeyPem: 'k' })],
      ['agent org', () => ledger.registerAgent({ orgId: bad, did: 'did:x', name: 'x' })],
    ];
    for (const [name, call] of calls) {
      await expect(call(), name).rejects.toThrow(InvalidRequestError);
    }
  });

  test('registering before a credit limit says what to do', async () => {
    const { ledger, mandate } = await setup();
    const orgId = await ledger.createOrganization({ name: 'no line' });
    const call = ledger.registerMandate({ orgId, signed: mandate() });
    await expect(call).rejects.toThrow(NotFoundError);
    await expect(ledger.getBalances(orgId)).rejects.toThrow(/setCreditLimit/);
    await expect(ledger.registerMandate({ orgId, signed: mandate() })).rejects.toThrow(/setCreditLimit/);
  });
});
