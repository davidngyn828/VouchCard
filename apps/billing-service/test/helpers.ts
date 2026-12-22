import { randomBytes, randomUUID } from 'node:crypto';
import { agentIdentities, createDb, payments } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { createLedger, type Ledger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate, signRequest } from '@vouchcard/mandate-dsl';
import { signWebhook } from '@vouchcard/rail-adapters';
import { issueOrgStatements } from '@vouchcard/statements';
import { eq } from 'drizzle-orm';
import { afterAll, expect } from 'vitest';
import { buildApp } from '../src/app';

export const { db, pool, close } = createDb(TEST_APP_URL, 30);
afterAll(() => close());

export const USD = 1_000_000n;
export const SECRET = 'bank-secret';
export const at = (iso: string) => new Date(`${iso}T12:00:00Z`);

export async function world(over: (ledger: Ledger) => Partial<Ledger> = () => ({})) {
  let clock = at('2025-01-01');
  const ledger = createLedger({ db, now: () => clock });
  const orgId = await ledger.createOrganization({ name: 'bank' });
  const principalId = randomUUID();
  const keys = generateKeyPair();
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: keys.publicKeyPem });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: 100_000n * USD });
  const app = buildApp({ db, ledger: { ...ledger, ...over(ledger) }, bankSecret: SECRET });

  /** Dates whatever the ledger records next. */
  const onDay = (when: string) => {
    clock = at(when);
  };
  const charge = (when: string, amount: bigint) => {
    clock = at(when);
    return ledger.forcePost({ orgId, idempotencyKey: randomUUID(), amount, settlementRef: randomUUID() });
  };
  /** Captured x402 payments, the i-th to seller number `to[i]`. Returns the sellers' addresses. */
  async function x402(when: string, amounts: bigint[], to: number[]) {
    clock = at(when);
    const did = `did:example:${randomUUID()}`;
    await ledger.registerAgent({ orgId, did, name: 'payer' });
    const [agent] = await db.select().from(agentIdentities).where(eq(agentIdentities.did, did));
    const { mandateId } = await ledger.registerMandate({
      orgId,
      signed: signMandate(
        {
          version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did, max_per_tx: '1000000',
          daily_limit: '9000000', monthly_cap: '9000000', blocked_mccs: [], allowed_currencies: ['USD'],
          expires_at: '2099-01-01T00:00:00Z', semantic_objective: 'x', escalation: {},
        },
        keys.privateKeyPem,
      ),
    });
    const sellers = [...new Set(to)].map(() => `0x${randomBytes(20).toString('hex')}`);
    for (const [i, amount] of amounts.entries()) {
      const payTo = sellers[to[i]!]!;
      const paymentId = randomUUID();
      await db.insert(payments).values({
        id: paymentId, orgId, agentId: agent!.id, mandateId, idempotencyKey: randomUUID(), requestHash: 'h', network: 'n',
        asset: 'a', payer: 'p', payTo, amountMicros: amount, nonce: randomUUID(), validBefore: clock, state: 'RECEIVED',
      });
      const { holdId } = await ledger.reserveMicroHold({
        orgId, idempotencyKey: randomUUID(), mandateId, agentDid: did, amount, currency: 'USD', payee: payTo,
      });
      await ledger.captureHold({ orgId, idempotencyKey: randomUUID(), holdId: holdId!, amount, settlementRef: `x402:${paymentId}` });
    }
    return sellers;
  }

  const issue = (when: string) => issueOrgStatements(db, orgId, at(when));

  const deliver = (body: unknown, options: { secret?: string; timestamp?: string } = {}) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const timestamp = options.timestamp ?? new Date().toISOString();
    return app.inject({
      method: 'POST', url: '/webhooks/bank/repayments', payload: raw,
      headers: {
        'content-type': 'application/json', 'x-timestamp': timestamp,
        'x-signature': signWebhook(options.secret ?? SECRET, timestamp, raw),
      },
    });
  };
  const payment = (amount_cents: number, over: object = {}) =>
    ({ payment_ref: `wire_${randomUUID()}`, org_id: orgId, amount_cents, ...over });

  const get = (path: string, as: { id?: string; keys?: typeof keys; agent?: string } = {}) => {
    const timestamp = new Date().toISOString();
    const actorId = as.agent ?? as.id ?? principalId;
    const signature = signRequest({ orgId, actorId, method: 'GET', path, timestamp, body: '' }, (as.keys ?? keys).privateKeyPem);
    return app.inject({
      method: 'GET', url: path,
      headers: {
        'x-org-id': orgId, 'x-timestamp': timestamp, 'x-signature': signature,
        ...(as.agent ? { 'x-agent-did': actorId } : { 'x-principal-id': actorId }),
      },
    });
  };

  const owed = async () => {
    const balances = await ledger.getBalances(orgId);
    expect(balances).toEqual(await ledger.entryTotals(orgId));
    return balances.receivable;
  };

  return { ledger, orgId, app, onDay, charge, x402, issue, deliver, payment, get, owed };
}
