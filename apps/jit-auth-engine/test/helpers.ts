import { randomBytes, randomUUID } from 'node:crypto';
import { agentIdentities, cardTransactions, createDb, holds, intentClearances, virtualCards } from '@vouchcard/db';
import { TEST_APP_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { signWebhook } from '@vouchcard/rail-adapters';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate, type Mandate } from '@vouchcard/mandate-dsl';
import { createRedis, normalizeMerchant, unlockStore, type Unlock } from '@vouchcard/unlock-store';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect } from 'vitest';
import { buildApp, type Deps } from '../src/app';

export const { db, close } = createDb(TEST_APP_URL, 40);
export const redis = createRedis(TEST_REDIS_URL);
export const store = unlockStore(redis);
beforeAll(() => redis.connect());
afterAll(async () => {
  await redis.quit();
  await close();
});

export const SECRET = 'test-webhook-secret';
export const USD = 1_000_000n;
export const usd = (n: number) => String(BigInt(n) * USD);

export type Payload = Record<string, unknown>;

export async function world(options: { mandate?: Partial<Mandate>; limit?: bigint; deps?: (d: Deps) => Partial<Deps> } = {}) {
  const ledger = createLedger({ db });
  const orgId = await ledger.createOrganization({ name: 'jit' });
  const principalId = randomUUID();
  const keys = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: keys.publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: 'a' });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: options.limit ?? 100_000n * USD });
  const signed = signMandate(
    {
      version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did,
      max_per_tx: usd(1000), daily_limit: usd(90_000), monthly_cap: usd(99_000),
      blocked_mccs: ['7995'], allowed_currencies: ['USD'], expires_at: '2099-01-01T00:00:00Z',
      semantic_objective: 'office supplies', escalation: {}, ...options.mandate,
    },
    keys.privateKeyPem,
  );
  const { mandateId } = await ledger.registerMandate({ orgId, signed });
  const [agent] = await db.select().from(agentIdentities).where(eq(agentIdentities.orgId, orgId));

  const base: Deps = { db, ledger, store, secret: SECRET };
  const app = buildApp({ ...base, ...options.deps?.(base) });

  /** What the gatekeeper leaves behind for an approved clearance. */
  async function cleared(maxDollars = 412, overrides: Partial<Unlock> = {}, ttlSeconds?: number) {
    const token = `tok_${randomBytes(32).toString('hex')}`;
    const clearanceId = randomUUID();
    await db.insert(intentClearances).values({
      id: clearanceId, orgId, agentId: agent!.id, mandateId, idempotencyKey: randomUUID(), requestHash: 'h', request: {},
      merchantNameNormalized: 'ACMESUPPLIES', requestedMicros: BigInt(maxDollars) * USD, maxMicros: BigInt(maxDollars) * USD,
      mcc: '5734', currency: 'USD', firstTimeMerchant: true, status: 'APPROVED', traceId: 't',
    });
    const [card] = await db.insert(virtualCards).values({
      orgId, clearanceId, mandateId, issuerProvider: 'simulated', token, cardType: 'SINGLE_USE', status: 'ACTIVE',
    }).returning();
    await store.put({
      cardId: card!.id, cardToken: token, clearanceId, orgId, mandateId, agentDid: did, maxMicros: usd(maxDollars),
      currency: 'USD', merchant: normalizeMerchant('Acme Supplies'), firstTimeMerchant: true, ...overrides,
    }, ttlSeconds);
    return { token, clearanceId };
  }

  const payload = (token: string, cents = 41200, overrides: Payload = {}): Payload => ({
    type: 'authorization.request', transaction_id: `tx_${randomUUID()}`, card_token: token, amount_cents: cents,
    currency: 'USD', merchant: { descriptor: 'ACME SUPPLIES #12', mcc: '5734' }, ...overrides,
  });

  const send = (body: Payload, signing: { secret?: string; at?: Date } = {}) => {
    const raw = JSON.stringify(body);
    const timestamp = (signing.at ?? new Date()).toISOString();
    return app.inject({
      method: 'POST', url: '/webhooks/issuer/auth', payload: raw,
      headers: {
        'content-type': 'application/json', 'x-timestamp': timestamp,
        'x-signature': signWebhook(signing.secret ?? SECRET, timestamp, raw),
      },
    });
  };
  const auth = async (body: Payload) => (await send(body)).json() as { result: string; reasons: string[] };

  const balances = async () => {
    const b = await ledger.getBalances(orgId);
    expect(b).toEqual(await ledger.entryTotals(orgId));
    return b;
  };
  const holdRows = () => db.select().from(holds).where(eq(holds.orgId, orgId));
  const txRows = () => db.select().from(cardTransactions).where(eq(cardTransactions.orgId, orgId));

  return { ledger, orgId, mandateId, did, app, cleared, payload, send, auth, balances, holdRows, txRows };
}
