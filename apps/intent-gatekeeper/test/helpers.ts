import { randomUUID } from 'node:crypto';
import { createDb, type Recorder } from '@vouchcard/db';
import { TEST_APP_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate, signRequest, type Mandate } from '@vouchcard/mandate-dsl';
import { createRedis, unlockStore } from '@vouchcard/unlock-store';
import { afterAll, beforeAll } from 'vitest';
import { buildApp } from '../src/app';
import type { Verdict, Verifier } from '../src/verifier';

export const { db, close } = createDb(TEST_APP_URL, 30);
export const redis = createRedis(TEST_REDIS_URL);
export const store = unlockStore(redis);
beforeAll(() => redis.connect());
afterAll(async () => {
  await redis.quit();
  await close();
});

export const USD = 1_000_000n;
export const usd = (n: number) => String(BigInt(n) * USD);

type Keys = ReturnType<typeof generateKeyPair>;
export type Signer = { orgId: string; actor: { did: string } | { principalId: string }; keys: Keys };

export async function call(app: ReturnType<typeof buildApp>, method: 'GET' | 'POST', path: string, body: unknown, signer: Signer, at = new Date()) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const timestamp = at.toISOString();
  const actorId = 'did' in signer.actor ? signer.actor.did : signer.actor.principalId;
  const signature = signRequest({ orgId: signer.orgId, actorId, method, path, timestamp, body: raw }, signer.keys.privateKeyPem);
  return app.inject({
    method, url: path, payload: raw || undefined,
    headers: {
      ...(raw ? { 'content-type': 'application/json' } : {}),
      'x-org-id': signer.orgId,
      ...('did' in signer.actor ? { 'x-agent-did': actorId } : { 'x-principal-id': actorId }),
      'x-timestamp': timestamp,
      'x-signature': signature,
    },
  });
}

export async function world(options: { mandate?: Partial<Mandate>; limit?: bigint; now?: () => Date; timings?: Recorder } = {}) {
  const ledger = createLedger({ db, now: options.now });
  const orgId = await ledger.createOrganization({ name: 'gk' });
  const principalId = randomUUID();
  const principalKeys = generateKeyPair();
  const agentKeys = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: principalKeys.publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: 'a', publicKeyPem: agentKeys.publicKeyPem });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: options.limit ?? 10_000n * USD });
  const signed = signMandate(
    {
      version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did,
      max_per_tx: usd(1000), daily_limit: usd(5000), monthly_cap: usd(9000),
      blocked_mccs: ['7995'], allowed_currencies: ['USD'], expires_at: '2099-01-01T00:00:00Z',
      semantic_objective: 'Buy a monitor for the office', escalation: {}, ...options.mandate,
    },
    principalKeys.privateKeyPem,
  );
  const { mandateId } = await ledger.registerMandate({ orgId, signed });

  const verifier = { calls: 0, seen: [] as unknown[], answer: { verdict: 'MATCH', flags: [], reason: 'ok' } as Verdict | (() => Promise<Verdict>) };
  const fake: Verifier = {
    verify: async (input) => {
      verifier.seen.push(input);
      verifier.calls++;
      return typeof verifier.answer === 'function' ? verifier.answer() : verifier.answer;
    },
  };
  const app = buildApp({ db, ledger, store, verifier: fake, now: options.now, verifierTimeoutMs: 100, timings: options.timings });

  const agent: Signer = { orgId, actor: { did }, keys: agentKeys };
  const principal: Signer = { orgId, actor: { principalId }, keys: principalKeys };

  const request = (dollars = 400, overrides: object = {}) => ({
    idempotencyKey: randomUUID(), mandateId, merchant: { name: 'Acme Supplies', url: 'https://acme.example' },
    mcc: '5734', lines: [{ description: 'Monitor', quantity: 1, unitPrice: usd(dollars) }],
    tax: '0', shipping: '0', total: usd(dollars), currency: 'USD', traceId: 'trace-1', reason: 'The office needs one', ...overrides,
  });
  const clear = (body: object = request()) => call(app, 'POST', '/v1/intents/clear', body, agent, options.now?.());

  return { ledger, orgId, mandateId, principalId, did, agent, principal, app, verifier, request, clear };
}
