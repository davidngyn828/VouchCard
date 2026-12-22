import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { agentIdentities, cardTransactions, createDb, holds, intentClearances, virtualCards } from '@vouchcard/db';
import { TEST_APP_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { buildApp as jit } from '@vouchcard/jit-auth-engine/app';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate } from '@vouchcard/mandate-dsl';
import { simulatedIssuer } from '@vouchcard/rail-adapters';
import { buildApp as settlement } from '@vouchcard/settlement-service';
import { createRedis, normalizeMerchant, unlockStore } from '@vouchcard/unlock-store';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll } from 'vitest';
import { buildSimulator } from '../src/app';

export const { db, close } = createDb(TEST_APP_URL, 30);
export const redis = createRedis(TEST_REDIS_URL);
const closers: (() => Promise<unknown>)[] = [];
beforeAll(() => redis.connect());
afterAll(async () => {
  for (const stop of closers.splice(0)) await stop();
  await redis.quit();
  await close();
});

export const WEBHOOK_SECRET = 'test-webhook-secret';
export const REVEAL_SECRET = 'test-reveal-secret';
export const USD = 1_000_000n;
export const merchant = { descriptor: 'ACME SUPPLIES #12', mcc: '5734' };

export async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  closers.push(() => app.close());
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

/** The real webhooks on local ports, the simulator in front of them, and one organization with cleared purchases. */
export async function world(options: { cvc?: () => string; fetch?: typeof fetch; retryMs?: number[] } = {}) {
  const ledger = createLedger({ db });
  const store = unlockStore(redis);
  const orgId = await ledger.createOrganization({ name: 'cards' });
  const principalId = randomUUID();
  const keys = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: keys.publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: 'a' });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: 10_000n * USD });
  const { mandateId } = await ledger.registerMandate({
    orgId,
    signed: signMandate(
      {
        version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did,
        max_per_tx: String(1000n * USD), daily_limit: String(5000n * USD), monthly_cap: String(9000n * USD), blocked_mccs: [],
        allowed_currencies: ['USD'], expires_at: '2099-01-01T00:00:00Z', semantic_objective: 'office supplies', escalation: {},
      },
      keys.privateKeyPem,
    ),
  });
  const [agent] = await db.select().from(agentIdentities).where(eq(agentIdentities.orgId, orgId));

  const authUrl = await listen(jit({ db, ledger, store, secret: WEBHOOK_SECRET }));
  const eventsUrl = await listen(settlement({ db, ledger, adapter: simulatedIssuer, secret: WEBHOOK_SECRET }));
  const simulator = buildSimulator({
    authUrl, eventsUrl, webhookSecret: WEBHOOK_SECRET, revealSecret: REVEAL_SECRET, cvc: options.cvc, fetch: options.fetch, retryMs: options.retryMs,
  });

  async function cleared(maxDollars = 100) {
    const token = `tok_${randomBytes(32).toString('hex')}`;
    const clearanceId = randomUUID();
    const max = BigInt(maxDollars) * USD;
    await db.insert(intentClearances).values({
      id: clearanceId, orgId, agentId: agent!.id, mandateId, idempotencyKey: randomUUID(), requestHash: 'h', request: {},
      merchantNameNormalized: 'ACMESUPPLIES', requestedMicros: max, maxMicros: max,
      mcc: '5734', currency: 'USD', firstTimeMerchant: true, status: 'APPROVED', traceId: 't',
    });
    const [card] = await db.insert(virtualCards).values({
      orgId, clearanceId, mandateId, issuerProvider: 'simulated', token, cardType: 'SINGLE_USE', status: 'ACTIVE',
    }).returning();
    await store.put({
      cardId: card!.id, cardToken: token, clearanceId, orgId, mandateId, agentDid: did, maxMicros: String(max),
      currency: 'USD', merchant: normalizeMerchant('Acme Supplies'), firstTimeMerchant: true,
    });
    return { token, clearanceId };
  }

  const reveal = (cardToken: string, secret: string | undefined = REVEAL_SECRET) => simulator.inject({
    method: 'POST', url: '/cards', payload: { cardToken }, headers: secret ? { authorization: `Bearer ${secret}` } : {},
  });
  const charge = async (body: object) => (await simulator.inject({ method: 'POST', url: '/charges', payload: body })).json();
  const txRows = () => db.select().from(cardTransactions).where(eq(cardTransactions.orgId, orgId));
  const holdRows = () => db.select().from(holds).where(eq(holds.orgId, orgId));

  return { ledger, orgId, simulator, cleared, reveal, charge, txRows, holdRows };
}
