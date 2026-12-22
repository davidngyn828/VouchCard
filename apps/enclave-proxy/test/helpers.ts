import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildSimulator } from '@vouchcard/card-simulator';
import { buildShop } from '@vouchcard/card-simulator/shop';
import { cardTransactions, createDb, holds, virtualCards } from '@vouchcard/db';
import { TEST_ADMIN_URL, TEST_APP_URL, TEST_PROXY_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { buildApp as gatekeeper } from '@vouchcard/intent-gatekeeper';
import { buildApp as jit } from '@vouchcard/jit-auth-engine/app';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate, signRequest } from '@vouchcard/mandate-dsl';
import { signWebhook, simulatedIssuer } from '@vouchcard/rail-adapters';
import { buildApp as settlement } from '@vouchcard/settlement-service';
import { createRedis, unlockStore } from '@vouchcard/unlock-store';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, vi } from 'vitest';
import { buildApp, type ProxyDeps } from '../src/app';
import { LAUNCH_ARGS } from '../src/egress';
import { issuerClient } from '../src/issuer';

export const { db, close } = createDb(TEST_APP_URL, 30);
/** As the proxy runs: it cannot write. */
const readOnly = createDb(TEST_PROXY_URL, 10, { options: '-c default_transaction_read_only=on' });
export const redis = createRedis(TEST_REDIS_URL);
export const lines: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
let browser: Promise<Browser> | undefined;
export const theBrowser = () => (browser ??= chromium.launch({ args: LAUNCH_ARGS }));

beforeAll(async () => {
  for (const level of ['log', 'error', 'warn', 'info', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.map(String).join(' ')));
  }
  await redis.connect();
});
afterAll(async () => {
  for (const stop of closers.splice(0).reverse()) await stop();
  await (await browser)?.close();
  await redis.quit();
  await readOnly.close();
  await close();
});

export const USD = 1_000_000n;
const usd = (n: number) => String(BigInt(n) * USD);
const WEBHOOK_SECRET = 'test-webhook-secret';
const REVEAL_SECRET = 'test-reveal-secret';

export async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  closers.push(() => app.close());
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

export type Received = { method: string; url: string; body: string };
type Answer = { status?: number; headers?: Record<string, string>; body?: string };

/** A small site of a test's own, remembering everything sent to it. */
export async function site(answer: (request: Received) => Answer | Promise<Answer> = () => ({})) {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', async () => {
      const seen = { method: request.method!, url: request.url!, body };
      received.push(seen);
      const { status = 200, headers = {}, body: reply = '' } = await answer(seen);
      response.writeHead(status, { 'content-type': 'text/html', ...headers });
      response.end(reply);
    });
  });
  server.on('upgrade', (request, socket) => {
    received.push({ method: 'UPGRADE', url: request.url!, body: '' });
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(async () => {
    server.closeAllConnections();
    server.close();
  });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

type Options = {
  /** Origins to list besides the demo shop. */
  shops?: string[];
  listShop?: boolean;
  processors?: string[];
  deps?: (deps: ProxyDeps) => Partial<ProxyDeps>;
  approvalOver?: number;
};

export async function world(options: Options = {}) {
  const ledger = createLedger({ db });
  const store = unlockStore(redis);
  const orgId = await ledger.createOrganization({ name: 'proxy' });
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

  const gateUrl = await listen(gatekeeper({
    db, ledger, store, verifier: { verify: async () => ({ verdict: 'MATCH', flags: [], reason: 'ok' }) },
  }));
  const authUrl = await listen(jit({ db, ledger, store, secret: WEBHOOK_SECRET }));
  const eventsUrl = await listen(settlement({ db, ledger, adapter: simulatedIssuer, secret: WEBHOOK_SECRET }));
  const issuerUrl = await listen(buildSimulator({ authUrl, eventsUrl, webhookSecret: WEBHOOK_SECRET, revealSecret: REVEAL_SECRET }));
  const shop = await listen(buildShop({ chargeUrl: `${issuerUrl}/charges` }));
  const issuer = issuerClient(issuerUrl, REVEAL_SECRET);

  const base: ProxyDeps = {
    db: readOnly.db, redis, store, issuer, browser: theBrowser, waitMs: 3000,
    shops: [...(options.listShop === false ? [] : [shop]), ...(options.shops ?? [])],
    processors: options.processors ?? [],
  };
  const deps = { ...base, ...options.deps?.(base) };
  const newProxy = (overrides: Partial<ProxyDeps> = {}) => listen(buildApp({ ...deps, ...overrides }));
  const proxy = await newProxy();

  const results: string[] = [];
  async function signed(url: string, path: string, body: unknown) {
    const raw = JSON.stringify(body);
    const timestamp = new Date().toISOString();
    const signature = signRequest({ orgId, actorId: did, method: 'POST', path, timestamp, body: raw }, agent.privateKeyPem);
    const response = await fetch(`${url}${path}`, {
      method: 'POST', body: raw,
      headers: {
        'content-type': 'application/json', 'x-org-id': orgId, 'x-agent-did': did,
        'x-timestamp': timestamp, 'x-signature': signature,
      },
    });
    return response.json() as Promise<any>;
  }

  /** A clearance from the real gatekeeper for `dollars` at the shop whose address is given. */
  async function clear(dollars: number, merchantUrl: string = shop) {
    const view = await signed(gateUrl, '/v1/intents/clear', {
      idempotencyKey: randomUUID(), mandateId, merchant: { name: 'Acme Supplies', url: merchantUrl }, mcc: '5734',
      lines: [{ description: 'Cable', quantity: 1, unitPrice: usd(dollars) }], tax: '0', shipping: '0', total: usd(dollars),
      currency: 'USD', traceId: 't', reason: 'Needed for the office',
    });
    return view.clearanceId as string;
  }

  async function pay(clearanceId: string, checkoutUrl: string, method: 'autofill' | 'token' = 'token', url: string = proxy) {
    const result = await signed(url, '/v1/checkouts', { clearanceId, checkoutUrl, method });
    results.push(JSON.stringify(result));
    return result;
  }

  /** A webhook as the issuer signs it. */
  async function webhook(kind: 'auth' | 'events', body: object) {
    const raw = JSON.stringify(body);
    const timestamp = new Date().toISOString();
    const response = await fetch(`${kind === 'auth' ? authUrl : eventsUrl}/webhooks/issuer/${kind}`, {
      method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': signWebhook(WEBHOOK_SECRET, timestamp, raw) },
    });
    return response.json() as Promise<any>;
  }
  const txRows = () => db.select().from(cardTransactions).where(eq(cardTransactions.orgId, orgId));
  const holdRows = () => db.select().from(holds).where(eq(holds.orgId, orgId));

  /** Every place a card number of this organization turns up where it must not. */
  async function leaks(extra: string[] = []): Promise<string[]> {
    const cards = await db.select().from(virtualCards).where(eq(virtualCards.orgId, orgId));
    const numbers = await Promise.all(cards.map(async (card) => (await issuer(card.token)).number));
    const places: [string, string][] = [
      ...results.map((text, i): [string, string] => [`result ${i}`, text]),
      ...lines.map((text, i): [string, string] => [`log line ${i}`, text]),
      ...extra.map((text, i): [string, string] => [`extra ${i}`, text]),
    ];
    for (const key of await redis.keys('vouch:*')) {
      const value = (await redis.type(key)) === 'hash' ? JSON.stringify(await redis.hgetall(key)) : await redis.get(key);
      places.push([`redis ${key}`, String(value)]);
    }
    const owner = new pg.Client({ connectionString: TEST_ADMIN_URL });
    await owner.connect();
    try {
      const tables = await owner.query("select tablename from pg_tables where schemaname = 'public'");
      for (const { tablename } of tables.rows) {
        for (const number of numbers) {
          const found = await owner.query(`select 1 from "${tablename}" t where t::text like $1 limit 1`, [`%${number}%`]);
          if (found.rowCount) places.push([`table ${tablename}`, number]);
        }
      }
    } finally {
      await owner.end();
    }
    return places.filter(([, text]) => numbers.some((number) => text.includes(number))).map(([place]) => place);
  }

  return { orgId, webhook, issuerUrl, revealSecret: REVEAL_SECRET, shop, proxy, newProxy, clear, pay, txRows, holdRows, leaks, results };
}
