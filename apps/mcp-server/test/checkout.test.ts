import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { buildSimulator } from '@vouchcard/card-simulator';
import { buildShop } from '@vouchcard/card-simulator/shop';
import { verifyRequest } from '@vouchcard/mandate-dsl';
import { buildApp as proxy, issuerClient } from '@vouchcard/enclave-proxy';
import { buildApp as jit } from '@vouchcard/jit-auth-engine/app';
import { createLedger } from '@vouchcard/ledger-service';
import { simulatedIssuer } from '@vouchcard/rail-adapters';
import { buildApp as settlement } from '@vouchcard/settlement-service';
import { createRedis, unlockStore } from '@vouchcard/unlock-store';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { db, world } from './helpers';

const redis = createRedis(process.env.REDIS_URL ?? 'redis://127.0.0.1:63799');
const apps: FastifyInstance[] = [];
beforeAll(() => redis.connect());
afterAll(async () => {
  for (const app of apps.reverse()) await app.close();
  await redis.quit();
});

const listen = async (app: FastifyInstance) => {
  apps.push(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
};

const TOOLS = [['autofill_checkout', 'autofill'], ['execute_tokenized_checkout', 'token']] as const;
const args = () => ({ clearanceId: randomUUID(), checkoutUrl: 'http://127.0.0.1:4009/checkout?total=20.00' });

/** A stand-in proxy that records what it is asked and answers with more than it should. */
function fakeProxy(answer: object) {
  const asked: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    asked.push({ url: String(input), headers: init!.headers as Record<string, string>, body: String(init!.body) });
    return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  };
  return { asked, fetchFn };
}

describe('the checkout tools', () => {
  test.each(TOOLS)('%s asks the proxy as the agent and passes on only the outcome', async (tool, method) => {
    const fake = fakeProxy({ status: 'declined', reasons: ['OVER_MAXIMUM'], cardToken: 'tok_secret', number: '9999990000000000' });
    const w = await world({ fetch: fake.fetchFn });
    const input = args();
    expect((await w.tool(tool, input)).data).toEqual({ status: 'declined', reasons: ['OVER_MAXIMUM'] });
    const [sent] = fake.asked;
    expect(sent!.url).toBe('http://127.0.0.1:4007/v1/checkouts');
    expect(JSON.parse(sent!.body)).toEqual({ ...input, method });
    expect(verifyRequest(
      { orgId: w.orgId, actorId: w.did, method: 'POST', path: '/v1/checkouts', timestamp: sent!.headers['x-timestamp']!, body: sent!.body },
      sent!.headers['x-signature']!, w.agentKeys.publicKeyPem, new Date(),
    )).toBe(true);
  });

  test('pays at the demo shop through the real proxy', async () => {
    const ledger = createLedger({ db });
    const secret = 'mcp-webhook';
    const authUrl = await listen(jit({ db, ledger, store: unlockStore(redis), secret }));
    const eventsUrl = await listen(settlement({ db, ledger, adapter: simulatedIssuer, secret }));
    const issuerUrl = await listen(buildSimulator({ authUrl, eventsUrl, webhookSecret: secret, revealSecret: 'reveal' }));
    const shop = await listen(buildShop({ chargeUrl: `${issuerUrl}/charges` }));
    const proxyUrl = await listen(proxy({
      db, redis, store: unlockStore(redis), shops: [shop], processors: [], issuer: issuerClient(issuerUrl, 'reveal'),
      browser: () => Promise.reject(new Error('not needed')),
    }));
    const w = await world({ config: { proxyUrl } });
    const { data } = await w.tool('request_payment_clearance', {
      purchaseId: randomUUID(), mandateId: w.mandateId, merchant: { name: 'Acme Supplies', url: shop }, mcc: '5734',
      lines: [{ description: 'Cable', quantity: 1, unitPrice: '20' }], tax: '0', shipping: '0', total: '20', traceId: 't', reason: 'Needed for the office',
    });
    const paid = await w.tool('execute_tokenized_checkout', {
      clearanceId: data.clearanceId, checkoutUrl: `${shop}/token-checkout?total=20.00`,
    });
    expect(paid.data).toEqual({ status: 'paid' });
    expect(w.results.join()).not.toContain('tok_');
  });

  test.each(TOOLS)('%s says it is safe to try again when the proxy is away', async (tool) => {
    const w = await world({ config: { proxyUrl: 'http://127.0.0.1:1' } });
    const result = await w.tool(tool, args());
    expect(result.isError).toBe(true);
    expect(result.data).toEqual({
      error: 'the checkout service could not be reached or failed; trying the same clearance again cannot pay twice',
      retrySafe: true,
    });
  });

  test('refuses an address over 2000 characters', async () => {
    const w = await world();
    const result = await w.tool('autofill_checkout', { ...args(), checkoutUrl: `http://a/${'x'.repeat(2000)}` });
    expect(result.isError).toBe(true);
  });
});
