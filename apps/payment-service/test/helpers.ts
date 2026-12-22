import { randomUUID } from 'node:crypto';
import { createDb, payments } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { createLedger, type Ledger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate, signRequest, type Mandate } from '@vouchcard/mandate-dsl';
import { eq } from 'drizzle-orm';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, expect } from 'vitest';
import { buildApp, type Deps } from '../src/app';
import { seller } from './seller';

export const { db, close } = createDb(TEST_APP_URL, 40);
afterAll(close);

export const walletKey = generatePrivateKey();

export async function world(options: { mandate?: Partial<Mandate>; limit?: bigint; deps?: (ledger: Ledger) => Partial<Deps> } = {}) {
  const ledger = createLedger({ db });
  const orgId = await ledger.createOrganization({ name: 'pay' });
  const principalId = randomUUID();
  const principalKeys = generateKeyPair();
  const agentKeys = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: principalKeys.publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: 'a', publicKeyPem: agentKeys.publicKeyPem });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: options.limit ?? 10_000_000n });
  const signed = signMandate(
    {
      version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did,
      max_per_tx: '5000000', daily_limit: '8000000', monthly_cap: '9000000',
      blocked_mccs: [], allowed_currencies: ['USD'], expires_at: '2099-01-01T00:00:00Z',
      semantic_objective: 'Buy data', escalation: {}, ...options.mandate,
    },
    principalKeys.privateKeyPem,
  );
  const { mandateId } = await ledger.registerMandate({ orgId, signed });
  const app = buildApp({ db, ledger, walletKey, ...options.deps?.(ledger) });

  const post = async (body: object, as: { did?: string; keys?: typeof agentKeys } = {}) => {
    const raw = JSON.stringify(body);
    const timestamp = new Date().toISOString();
    const actorId = as.did ?? did;
    const signature = signRequest(
      { orgId, actorId, method: 'POST', path: '/v1/payments', timestamp, body: raw },
      (as.keys ?? agentKeys).privateKeyPem,
    );
    return app.inject({
      method: 'POST', url: '/v1/payments', payload: raw,
      headers: { 'content-type': 'application/json', 'x-org-id': orgId, 'x-agent-did': actorId, 'x-timestamp': timestamp, 'x-signature': signature },
    });
  };
  const body = (paymentRequired = seller(db).required, over: object = {}) =>
    ({ idempotencyKey: randomUUID(), mandateId, paymentRequired, ...over });
  const rows = () => db.select().from(payments).where(eq(payments.orgId, orgId));

  /** Balances match the entries and nothing but `held` is reserved. */
  const expectHeld = async (held: bigint) => {
    const balances = await ledger.getBalances(orgId);
    expect(balances).toEqual(await ledger.entryTotals(orgId));
    expect(balances).toMatchObject({ held, receivable: 0n });
  };

  return { ledger, orgId, mandateId, did, agentKeys, principalKeys, principalId, app, post, body, rows, expectHeld };
}
