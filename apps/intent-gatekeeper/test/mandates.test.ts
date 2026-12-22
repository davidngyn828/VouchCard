import { randomUUID } from 'node:crypto';
import { agentIdentities } from '@vouchcard/db';
import { generateKeyPair, signMandate, type Mandate } from '@vouchcard/mandate-dsl';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { maxCharge } from '../src/schema';
import { call, db, usd, USD, world } from './helpers';

type World = Awaited<ReturnType<typeof world>>;
const read = async (w: World) => (await call(w.app, 'GET', '/v1/mandates', undefined, w.agent)).json().mandates;
const cart = (w: World, total: bigint) =>
  w.request(1, { lines: [{ description: 'Monitor', quantity: 1, unitPrice: String(total) }], total: String(total) });

async function register(w: World, over: Partial<Mandate>, keys: ReturnType<typeof generateKeyPair>, principalId: string) {
  const signed = signMandate(
    {
      version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: w.did,
      max_per_tx: usd(10), daily_limit: usd(10), monthly_cap: usd(10), blocked_mccs: [], allowed_currencies: ['USD'],
      expires_at: '2099-01-01T00:00:00Z', semantic_objective: 'other', escalation: {}, ...over,
    },
    keys.privateKeyPem,
  );
  return (await w.ledger.registerMandate({ orgId: w.orgId, signed })).mandateId;
}

describe('the agent’s mandates', () => {
  test('an agent reads its own live mandates and what it can still spend', async () => {
    const w = await world({ limit: 100n * USD, mandate: { escalation: { amount_over: usd(50) } } });
    expect(await read(w)).toEqual([{
      mandateId: w.mandateId, objective: 'Buy a monitor for the office', maxPerTx: usd(1000), dailyLimit: usd(5000),
      monthlyCap: usd(9000), allowedMccs: null, blockedMccs: ['7995'], expiresAt: '2099-01-01T00:00:00Z',
      microPayments: true, approvalOver: usd(50), approvalForNewMerchant: false, leftToday: usd(5000),
      leftThisMonth: usd(9000), largestCardTotal: '97087379', largestMicroPayment: usd(1),
    }]);
  });

  test('the largest card total clears and one micro-dollar more does not', async () => {
    const w = await world({ limit: 100n * USD });
    const largest = BigInt((await read(w))[0].largestCardTotal);
    expect((await w.clear(cart(w, largest + 1n))).json()).toMatchObject({ status: 'DENIED', reasons: ['INSUFFICIENT_CREDIT'] });
    expect((await w.clear(cart(w, largest))).json()).toMatchObject({ status: 'APPROVED' });
  });

  test('the same boundary under a daily limit and after spending', async () => {
    const w = await world({ mandate: { daily_limit: usd(200) } });
    await w.ledger.reserveHold({
      orgId: w.orgId, idempotencyKey: randomUUID(), mandateId: w.mandateId, agentDid: w.did, amount: 150n * USD,
      currency: 'USD', mcc: '5734',
    });
    const [mandate] = await read(w);
    expect(mandate).toMatchObject({ leftToday: usd(50), leftThisMonth: usd(8850) });
    const largest = BigInt(mandate.largestCardTotal);
    const preview = (amount: bigint) => w.ledger.previewSpend({
      orgId: w.orgId, mandateId: w.mandateId, agentDid: w.did, amount, currency: 'USD', mcc: '5734',
    });
    expect((await preview(maxCharge(largest))).decision).toBe('ALLOW');
    expect(await preview(maxCharge(largest + 1n))).toMatchObject({ decision: 'DENY', reasons: ['OVER_DAILY'] });
  });

  test('no micro figure when a category list excludes micro-payments; nothing at all when suspended', async () => {
    const w = await world({ mandate: { allowed_mccs: ['5734'] } });
    expect((await read(w))[0]).toMatchObject({ microPayments: false, largestMicroPayment: '0', allowedMccs: ['5734'] });
    await db.update(agentIdentities).set({ status: 'SUSPENDED' }).where(eq(agentIdentities.did, w.did));
    expect((await read(w))[0]).toMatchObject({ largestCardTotal: '0', largestMicroPayment: '0' });
  });

  test('revoked, replaced, expired and another agent’s mandates are not listed; a principal is refused', async () => {
    const w = await world();
    const principalId = randomUUID();
    const keys = generateKeyPair();
    await w.ledger.addPrincipalKey({ orgId: w.orgId, principalId, publicKeyPem: keys.publicKeyPem });
    const revoked = await register(w, {}, keys, principalId);
    await w.ledger.revokeMandate({ orgId: w.orgId, mandateId: revoked });
    await register(w, { expires_at: '2000-01-01T00:00:00Z' }, keys, principalId);
    const old = await register(w, {}, keys, principalId);
    const replacement = await register(w, { supersedes: old }, keys, principalId);
    const otherDid = `did:example:${randomUUID()}`;
    await w.ledger.registerAgent({ orgId: w.orgId, did: otherDid, name: 'other' });
    await register(w, { agent_did: otherDid }, keys, principalId);

    expect((await read(w)).map((m: { mandateId: string }) => m.mandateId).sort()).toEqual([w.mandateId, replacement].sort());
    expect((await call(w.app, 'GET', '/v1/mandates', undefined, w.principal)).statusCode).toBe(401);
  });
});
