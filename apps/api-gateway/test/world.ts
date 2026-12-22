/** A principal with a passkey session, an agent, and the real gatekeeper on a free port. */
import { randomUUID } from 'node:crypto';
import { createDb, timingRecorder } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { buildApp as buildGatekeeper } from '@vouchcard/intent-gatekeeper';
import { buildApp as buildWebhook } from '@vouchcard/jit-auth-engine/app';
import { signWebhook, simulatedIssuer } from '@vouchcard/rail-adapters';
import { buildApp as buildSettlement } from '@vouchcard/settlement-service';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, mandateBytes, signRequest, type Mandate } from '@vouchcard/mandate-dsl';
import { unlockStore } from '@vouchcard/unlock-store';
import { afterAll, expect } from 'vitest';
import { gateway, post, redis, session, type Gateway, type Passkey } from './helpers';

export const services = createDb(TEST_APP_URL);
let close: (() => Promise<void>) | undefined;
afterAll(async () => {
  await close?.();
  await services.close();
});

export async function gatekeeper(): Promise<string> {
  const app = buildGatekeeper({
    db: services.db, ledger: createLedger({ db: services.db }), store: unlockStore(redis),
    timings: timingRecorder(services.db),
    verifier: { verify: async () => ({ verdict: 'MATCH', flags: [], reason: 'looks like the objective' }) },
  });
  close = () => app.close();
  return app.listen({ port: 0, host: '127.0.0.1' });
}

export const USD = 1_000_000n;
export const usd = (n: number) => String(BigInt(n) * USD);

export const mandateFor = (principalId: string, agentDid: string, overrides: Partial<Mandate> = {}): Mandate => ({
  version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: agentDid,
  max_per_tx: usd(200), daily_limit: usd(500), monthly_cap: usd(900), blocked_mccs: ['7995'], allowed_currencies: ['USD'],
  expires_at: '2099-01-01T00:00:00.000Z', semantic_objective: 'Office supplies', escalation: { amount_over: usd(50) },
  ...overrides,
});

export const signed = (passkey: Passkey, mandate: Mandate) => ({ mandate, passkey: passkey.sign(mandateBytes(mandate)) });

export async function world(app: Gateway) {
  const w = await session(app);
  const agentKeys = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await w.ledger.registerAgent({ orgId: w.orgId, did, name: 'shopper', publicKeyPem: agentKeys.publicKeyPem });

  const create = (mandate: Mandate = mandateFor(w.principalId, did)) => post(app, '/v1/mandates', signed(w.passkey, mandate), w.headers);
  return { ...w, did, agentKeys, create };
}

/** The agent asks to buy something for `dollars`. */
export async function ask(gatekeeperUrl: string, w: Awaited<ReturnType<typeof world>>, mandateId: string, dollars = 60) {
  const path = '/v1/intents/clear';
  const body = JSON.stringify({
    idempotencyKey: randomUUID(), mandateId, merchant: { name: 'Acme Supplies', url: 'https://acme.example' }, mcc: '5734',
    lines: [{ description: 'Stapler', quantity: 1, unitPrice: usd(dollars) }], tax: '0', shipping: '0',
    total: usd(dollars), currency: 'USD', traceId: 't1', reason: 'Needed for the office',
  });
  const timestamp = new Date().toISOString();
  const signature = signRequest(
    { orgId: w.orgId, actorId: w.did, method: 'POST', path, timestamp, body }, w.agentKeys.privateKeyPem,
  );
  const response = await fetch(`${gatekeeperUrl}${path}`, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-org-id': w.orgId, 'x-agent-did': w.did, 'x-timestamp': timestamp, 'x-signature': signature },
  });
  return (await response.json()) as { clearanceId: string; status: string; cardToken?: string };
}

const SECRET = 'test-webhook-secret';

/** The card issuer, talking to the real webhook and settlement services. */
export function charges(clearance: { cardToken?: string }) {
  const card_token = clearance.cardToken!;
  const ledger = createLedger({ db: services.db });
  const webhook = buildWebhook({
    db: services.db, ledger, store: unlockStore(redis), secret: SECRET, timings: timingRecorder(services.db),
  });
  const settlement = buildSettlement({ db: services.db, ledger, adapter: simulatedIssuer, secret: SECRET });
  const send = async (app: typeof webhook, url: string, body: object) => {
    const payload = JSON.stringify(body);
    const timestamp = new Date().toISOString();
    const response = await app.inject({
      method: 'POST', url, payload,
      headers: { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': signWebhook(SECRET, timestamp, payload) },
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  };
  const event = (body: object) =>
    send(settlement, '/webhooks/issuer/events', { event_id: `ev_${randomUUID()}`, card_token, ...body });
  return {
    async auth(dollars: number, descriptor = 'ACME SUPPLIES #12') {
      const id = `tx_${randomUUID()}`;
      const answer = await send(webhook, '/webhooks/issuer/auth', {
        type: 'authorization.request', transaction_id: id, card_token, amount_cents: dollars * 100,
        currency: 'USD', merchant: { descriptor, mcc: '5734' },
      });
      return { id, ...(answer as { result: string; reasons: string[] }) };
    },
    capture: (authorization_id: string, dollars: number, final = true) =>
      event({ type: 'capture', authorization_id, amount_cents: dollars * 100, final }),
    reversal: (authorization_id: string) => event({ type: 'reversal', authorization_id }),
    refund: (dollars: number) => event({ type: 'refund', amount_cents: dollars * 100 }),
  };
}

export { gateway };
