import { randomBytes, randomUUID } from 'node:crypto';
import { agentIdentities, cardTransactions, createDb, holds, intentClearances, virtualCards } from '@vouchcard/db';
import { TEST_APP_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { authorize } from '@vouchcard/jit-auth-engine';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate } from '@vouchcard/mandate-dsl';
import { signWebhook, simulatedIssuer } from '@vouchcard/rail-adapters';
import { createRedis, normalizeMerchant, unlockStore } from '@vouchcard/unlock-store';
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
export const LIMIT = 100_000n * USD;
export const DAILY = 1000n * USD;

export async function world(options: { deps?: (d: Deps) => Partial<Deps> } = {}) {
  const ledger = createLedger({ db });
  const orgId = await ledger.createOrganization({ name: 'settle' });
  const principalId = randomUUID();
  const keys = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: keys.publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: 'a' });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: LIMIT });
  const { mandateId } = await ledger.registerMandate({
    orgId,
    signed: signMandate(
      {
        version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did,
        max_per_tx: usd(10_000), daily_limit: String(DAILY), monthly_cap: usd(99_000), blocked_mccs: [],
        allowed_currencies: ['USD'], expires_at: '2099-01-01T00:00:00Z', semantic_objective: 'office supplies', escalation: {},
      },
      keys.privateKeyPem,
    ),
  });
  const [agent] = await db.select().from(agentIdentities).where(eq(agentIdentities.orgId, orgId));

  const base: Deps = { db, ledger, adapter: simulatedIssuer, secret: SECRET };
  const app = buildApp({ ...base, ...options.deps?.(base) });

  /** A cleared single-use card, as the gatekeeper leaves it. */
  async function card() {
    const token = `tok_${randomBytes(32).toString('hex')}`;
    const clearanceId = randomUUID();
    await db.insert(intentClearances).values({
      id: clearanceId, orgId, agentId: agent!.id, mandateId, idempotencyKey: randomUUID(), requestHash: 'h', request: {},
      merchantNameNormalized: 'ACMESUPPLIES', requestedMicros: 400n * USD, maxMicros: 412n * USD,
      mcc: '5734', currency: 'USD', firstTimeMerchant: true, status: 'APPROVED', traceId: 't',
    });
    const [row] = await db.insert(virtualCards).values({
      orgId, clearanceId, mandateId, issuerProvider: 'simulated', token, cardType: 'SINGLE_USE', status: 'ACTIVE',
    }).returning();
    await store.put({
      cardId: row!.id, cardToken: token, clearanceId, orgId, mandateId, agentDid: did, maxMicros: usd(412),
      currency: 'USD', merchant: normalizeMerchant('Acme Supplies'), firstTimeMerchant: true,
    });
    return { token, clearanceId, id: row!.id };
  }

  const txId = () => `tx_${randomUUID()}`;
  const authRequest = (token: string, id: string, dollars = 100) => ({
    type: 'authorization.request', transaction_id: id, card_token: token, amount_cents: dollars * 100,
    currency: 'USD', merchant: { descriptor: 'ACME SUPPLIES', mcc: '5734' },
  });
  const charge = (token: string, id: string, dollars = 100) =>
    authorize({ db, ledger, store, secret: SECRET }, simulatedIssuer.parseAuthorization(authRequest(token, id, dollars))!);
  /** An approved $100 charge on a fresh card. */
  async function authorized() {
    const c = await card();
    const id = txId();
    expect((await charge(c.token, id)).result).toBe('APPROVED');
    return { ...c, txId: id };
  }

  const send = async (body: object) => {
    const raw = JSON.stringify(body);
    const timestamp = new Date().toISOString();
    const res = await app.inject({
      method: 'POST', url: '/webhooks/issuer/events', payload: raw,
      headers: { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': signWebhook(SECRET, timestamp, raw) },
    });
    return { status: res.statusCode, ...(res.json() as { outcome?: string; flags?: string[] }) };
  };
  const event = (type: string, token: string, fields: object) => ({
    type, event_id: `ev_${randomUUID()}`, card_token: token, ...fields,
  });
  const capture = (c: { token: string }, authorization_id: string, dollars: number, extra: object = {}) =>
    event('capture', c.token, { authorization_id, amount_cents: dollars * 100, ...extra });
  const reversal = (c: { token: string }, authorization_id: string, dollars?: number) =>
    event('reversal', c.token, { authorization_id, ...(dollars ? { amount_cents: dollars * 100 } : {}) });
  const refund = (c: { token: string }, dollars: number) => event('refund', c.token, { amount_cents: dollars * 100 });

  /** Balances in dollars, checked against the entries. */
  const balances = async () => {
    const b = await ledger.getBalances(orgId);
    expect(b).toEqual(await ledger.entryTotals(orgId));
    return { held: b.held / USD, owed: b.receivable / USD };
  };
  /** The mandate's spend today is exactly `dollars`. */
  const expectSpent = async (dollars: bigint) => {
    const probe = (amount: bigint) =>
      ledger.previewSpend({ orgId, mandateId, agentDid: did, amount, currency: 'USD', mcc: '5734' });
    const left = DAILY - dollars * USD;
    expect((await probe(left)).reasons).toEqual([]);
    expect((await probe(left + 1n)).reasons).toEqual(['OVER_DAILY']);
  };
  const txRow = async (id: string) =>
    (await db.select().from(cardTransactions).where(eq(cardTransactions.issuerTxId, id)))[0];
  const holdRows = () => db.select().from(holds).where(eq(holds.orgId, orgId));

  return {
    ledger, orgId, mandateId, did, app, card, txId, charge, authRequest, authorized,
    send, capture, reversal, refund, balances, expectSpent, txRow, holdRows,
  };
}
