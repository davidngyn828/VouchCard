import { randomUUID } from 'node:crypto';
import { agentIdentities, ledgerTransactions } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { db, expectReconciled, setup, USD } from './helpers';

async function world(limit = 1000n * USD) {
  const s = await setup(limit);
  const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed: s.mandate({ blocked_mccs: ['7995'] }) });
  const q = (amount: bigint) => ({ orgId: s.orgId, mandateId, agentDid: s.agentDid, amount, currency: 'USD', mcc: '4511' });
  const reserve = (amount: bigint, clearanceId?: string) =>
    s.ledger.reserveHold({ ...q(amount), idempotencyKey: s.key(), clearanceId });
  return { ...s, mandateId, q, reserve };
}

const rows = (orgId: string) => db.select().from(ledgerTransactions).where(eq(ledgerTransactions.orgId, orgId));

describe('clearances', () => {
  test('a second hold for one clearance is rejected, even after release', async () => {
    const w = await world();
    const clearanceId = randomUUID();
    const first = await w.reserve(10n * USD, clearanceId);
    expect(first.status).toBe('POSTED');
    expect((await w.reserve(10n * USD, clearanceId)).reasons).toEqual(['CLEARANCE_ALREADY_USED']);
    await w.ledger.releaseHold({ orgId: w.orgId, idempotencyKey: w.key(), holdId: first.holdId! });
    expect((await w.reserve(10n * USD, clearanceId)).reasons).toEqual(['CLEARANCE_ALREADY_USED']);
  });

  test('20 parallel holds for one clearance: one posts', async () => {
    const w = await world();
    const clearanceId = randomUUID();
    const results = await Promise.all(Array.from({ length: 20 }, () => w.reserve(10n * USD, clearanceId)));
    expect(results.filter((r) => r.status === 'POSTED')).toHaveLength(1);
    expect((await expectReconciled(w.ledger, w.orgId)).held).toBe(10n * USD);
  });

  test('previewSpend reports what reserveHold would, and writes nothing', async () => {
    const w = await world();
    const before = (await rows(w.orgId)).length;
    expect(await w.ledger.previewSpend(w.q(10n * USD))).toEqual({ decision: 'ALLOW', reasons: [] });
    expect(await w.ledger.previewSpend({ ...w.q(10n * USD), mcc: '7995' })).toEqual({ decision: 'DENY', reasons: ['MCC_BLOCKED'] });
    expect((await rows(w.orgId)).length).toBe(before);
  });

  test('previewSpend of a suspended agent over credit reports both', async () => {
    const w = await world(5n * USD);
    await db.update(agentIdentities).set({ status: 'SUSPENDED' }).where(eq(agentIdentities.did, w.agentDid));
    expect(await w.ledger.previewSpend(w.q(10n * USD))).toEqual({
      decision: 'DENY', reasons: ['AGENT_SUSPENDED', 'INSUFFICIENT_CREDIT'],
    });
  });

  test('findOperation returns the stored result, or nothing', async () => {
    const w = await world();
    const op = { ...w.q(10n * USD), idempotencyKey: 'auth:1' };
    const result = await w.ledger.reserveHold(op);
    expect(await w.ledger.findOperation({ orgId: w.orgId, idempotencyKey: 'auth:1' })).toEqual(result);
    expect(await w.ledger.findOperation({ orgId: w.orgId, idempotencyKey: 'nope' })).toBeUndefined();
  });

  test('registerAgent stores a public key', async () => {
    const w = await world();
    const id = await w.ledger.registerAgent({ orgId: w.orgId, did: 'did:example:keyed', name: 'k', publicKeyPem: 'PEM' });
    const [row] = await db.select().from(agentIdentities).where(eq(agentIdentities.id, id));
    expect(row!.publicKey).toBe('PEM');
  });
});
