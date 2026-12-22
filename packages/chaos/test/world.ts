/** One organization and the real services, each built over a connection that may be stopped. */
import { randomUUID } from 'node:crypto';
import { buildApp as buildBilling } from '@vouchcard/billing-service';
import { createDb, type Db } from '@vouchcard/db';
import { TEST_APP_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { buildApp as buildGatekeeper } from '@vouchcard/intent-gatekeeper';
import { buildApp as buildWebhook } from '@vouchcard/jit-auth-engine/app';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, hashRequest, signDecision, signMandate, signRequest, type Decision } from '@vouchcard/mandate-dsl';
import { buildApp as buildPayments } from '@vouchcard/payment-service';
import { signWebhook, simulatedChain, simulatedIssuer, simulatedSettle } from '@vouchcard/rail-adapters';
import { buildApp as buildSettlement } from '@vouchcard/settlement-service';
import { createRedis, unlockStore, type Redis } from '@vouchcard/unlock-store';
import { resolvePayments } from '@vouchcard/workflows/payments';
import { sweep } from '@vouchcard/workflows/sweep';
import type { FastifyInstance } from 'fastify';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll } from 'vitest';
import { mortal, type Mortal } from './mortal';

export type Svc = { db: Db; redis: Redis };

const pool = createDb(TEST_APP_URL, 20);
const redis = createRedis(TEST_REDIS_URL);
await redis.connect();
/** The connections of everything that is not being stopped. */
export const healthy: Svc = { db: pool.db, redis };
export const ledger = createLedger({ db: pool.db });
export const store = unlockStore(redis);
afterAll(async () => {
  await redis.quit();
  await pool.close();
});

export const USD = 1_000_000n;
export const usd = (n: number) => String(BigInt(n) * USD);
export const SECRET = 'test-webhook-secret';
const walletKey = generatePrivateKey();

export const gatekeeper = ({ db, redis }: Svc) => buildGatekeeper({
  db, ledger: createLedger({ db }), store: unlockStore(redis),
  verifier: { verify: async () => ({ verdict: 'MATCH', flags: [], reason: 'ok' }) },
});
export const webhook = ({ db, redis }: Svc) =>
  buildWebhook({ db, ledger: createLedger({ db }), store: unlockStore(redis), secret: SECRET });
export const settlement = ({ db }: Svc) =>
  buildSettlement({ db, ledger: createLedger({ db }), adapter: simulatedIssuer, secret: SECRET });
export const billing = ({ db }: Svc) => buildBilling({ db, ledger: createLedger({ db }), bankSecret: SECRET });
export const payments = ({ db }: Svc) => buildPayments({ db, ledger: createLedger({ db }), walletKey });

/** The background jobs, as if run `minutes` from now. */
export async function jobs(minutes: number) {
  const now = () => new Date(Date.now() + minutes * 60_000);
  await sweep({ db: pool.db, ledger, now });
  await resolvePayments({ db: pool.db, ledger, chain: simulatedChain(pool.db), now });
}

export type Case = { act(): Promise<unknown>; recover(): Promise<void>; check(): Promise<void> };

/**
 * Run a flow once to count the writes its stoppable part makes, then once for each of them with the
 * process dying just after it. What a stopped process answers is lost with it.
 */
export async function everyStop(flow: (m: Mortal) => Promise<Case>): Promise<number> {
  const measure = await mortal();
  const whole = await flow(measure);
  const before = measure.writes();
  await whole.act();
  const count = measure.writes() - before;
  await whole.recover();
  await whole.check();
  await measure.close();
  if (count === 0) throw new Error('nothing to stop: the flow made no writes');

  for (let k = 1; k <= count; k++) {
    const m = await mortal();
    try {
      const run = await flow(m);
      m.dieAfter(k);
      await run.act().catch(() => {});
      if (!m.dead()) throw new Error('the process did not stop');
      await run.recover();
      await run.check();
    } catch (error) {
      throw new Error(`stopped after write ${k} of ${count}: ${(error as Error).message}`, { cause: error });
    } finally {
      await m.close();
    }
  }
  return count;
}

export async function world(options: { approvalOver?: number } = {}) {
  const orgId = await ledger.createOrganization({ name: 'chaos' });
  const principalId = randomUUID();
  const principal = generateKeyPair();
  const agent = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: principal.publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: 'a', publicKeyPem: agent.publicKeyPem });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: 10_000n * USD });
  const { mandateId } = await ledger.registerMandate({
    orgId,
    signed: signMandate(
      {
        version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did,
        max_per_tx: usd(1000), daily_limit: usd(5000), monthly_cap: usd(9000), blocked_mccs: [],
        allowed_currencies: ['USD'], expires_at: '2099-01-01T00:00:00Z', semantic_objective: 'office supplies',
        escalation: options.approvalOver === undefined ? {} : { amount_over: usd(options.approvalOver) },
      },
      principal.privateKeyPem,
    ),
  });

  async function signed(
    app: FastifyInstance, who: 'agent' | 'principal', method: 'GET' | 'POST', path: string, body?: object, at = new Date(),
  ) {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const timestamp = at.toISOString();
    const actorId = who === 'agent' ? did : principalId;
    const key = who === 'agent' ? agent.privateKeyPem : principal.privateKeyPem;
    const signature = signRequest({ orgId, actorId, method, path, timestamp, body: raw }, key);
    const response = await app.inject({
      method, url: path, payload: raw || undefined,
      headers: {
        ...(raw ? { 'content-type': 'application/json' } : {}),
        'x-org-id': orgId, [who === 'agent' ? 'x-agent-did' : 'x-principal-id']: actorId,
        'x-timestamp': timestamp, 'x-signature': signature,
      },
    });
    return { status: response.statusCode, body: response.json() as any };
  }

  /** A signed webhook from the issuer or the bank. */
  async function hook(app: FastifyInstance, url: string, body: object) {
    const payload = JSON.stringify(body);
    const timestamp = new Date().toISOString();
    const response = await app.inject({
      method: 'POST', url, payload,
      headers: { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': signWebhook(SECRET, timestamp, payload) },
    });
    return { status: response.statusCode, body: response.json() as any };
  }

  const request = (dollars: number) => ({
    idempotencyKey: randomUUID(), mandateId, merchant: { name: 'Acme Supplies', url: 'https://acme.example' },
    mcc: '5734', lines: [{ description: 'Cable', quantity: 1, unitPrice: usd(dollars) }], tax: '0', shipping: '0',
    total: usd(dollars), currency: 'USD', traceId: 't', reason: 'Needed for the office',
  });

  const clear = (app: FastifyInstance, body: object) => signed(app, 'agent', 'POST', '/v1/intents/clear', body);
  const read = async (app: FastifyInstance, id: string) => (await signed(app, 'agent', 'GET', `/v1/intents/${id}`)).body;

  async function decide(app: FastifyInstance, id: string, decision: Decision['decision']) {
    const seen = (await signed(gatekeeper(healthy), 'principal', 'GET', `/v1/intents/${id}`)).body;
    const signature = signDecision(
      { clearanceId: id, requestHash: hashRequest(seen.request), maxMicros: seen.maxAmount, decision }, principal.privateKeyPem,
    );
    return signed(app, 'principal', 'POST', `/v1/intents/${id}/approve`, { decision, signature });
  }

  /** A purchase cleared and ready to be charged. */
  async function approved(dollars = 40) {
    const { body } = await clear(gatekeeper(healthy), request(dollars));
    return { clearanceId: body.clearanceId as string, cardToken: body.cardToken as string };
  }

  const authorization = (card: { cardToken: string }, txId: string, dollars: number) => ({
    type: 'authorization.request', transaction_id: txId, card_token: card.cardToken, amount_cents: dollars * 100,
    currency: 'USD', merchant: { descriptor: 'ACME SUPPLIES', mcc: '5734' },
  });
  const charge = (app: FastifyInstance, body: object) => hook(app, '/webhooks/issuer/auth', body);
  const send = (app: FastifyInstance, event: object) => hook(app, '/webhooks/issuer/events', event);
  const repay = (app: FastifyInstance, body: object) => hook(app, '/webhooks/bank/repayments', body);

  /** A card purchase approved and charged, its money held. */
  async function held(dollars = 100) {
    const card = await approved(dollars);
    const txId = `tx_${randomUUID()}`;
    await charge(webhook(healthy), authorization(card, txId, dollars));
    const event = (type: 'capture' | 'reversal' | 'refund', over: object = {}) => ({
      type, event_id: `ev_${randomUUID()}`, card_token: card.cardToken,
      ...(type === 'refund' ? {} : { authorization_id: txId }), ...over,
    });
    return { ...card, txId, event };
  }

  const terms = (amount = 4000n, payTo = `0x${randomUUID().replaceAll('-', '')}00000000`) => Buffer.from(JSON.stringify({
    x402Version: 2,
    resource: { url: 'https://api.example/data' },
    accepts: [{
      scheme: 'exact', network: 'eip155:84532', amount: amount.toString(), payTo,
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' },
    }],
  })).toString('base64');
  const micro = (amount = 4000n) => {
    const payTo = `0x${randomUUID().replaceAll('-', '')}00000000`;
    const body = { idempotencyKey: randomUUID(), mandateId, paymentRequired: terms(amount, payTo) };
    /** The seller collects: the payment's nonce is spent on the chain. */
    const settle = (header: string) => simulatedSettle(pool.db, header, { payTo, amountMicros: amount }, new Date());
    return { body, settle };
  };
  const pay = (app: FastifyInstance, body: object) => signed(app, 'agent', 'POST', '/v1/payments', body);

  /** `at` must be the proxy's own time, which a test may have moved on. */
  const checkout = (app: FastifyInstance, body: object, at?: Date) => signed(app, 'agent', 'POST', '/v1/checkouts', body, at);

  const balances = async () => {
    const b = await ledger.getBalances(orgId);
    return { available: b.available, held: b.held, owed: b.receivable };
  };

  return {
    orgId, mandateId, request, clear, read, decide, approved, authorization, charge, send, repay, held, micro, pay, checkout, balances,
  };
}

export type World = Awaited<ReturnType<typeof world>>;
