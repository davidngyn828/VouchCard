import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createDb, payments } from '@vouchcard/db';
import { TEST_APP_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { buildApp as gatekeeper } from '@vouchcard/intent-gatekeeper';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate, type Mandate } from '@vouchcard/mandate-dsl';
import { buildApp as paymentService } from '@vouchcard/payment-service';
import { createRedis, unlockStore } from '@vouchcard/unlock-store';
import { eq } from 'drizzle-orm';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, beforeAll } from 'vitest';
import { startSeller } from '../demo/seller';
import { buildServer } from '../src/app';
import type { Config } from '../src/config';

export const { db, close } = createDb(TEST_APP_URL, 30);
const redis = createRedis(TEST_REDIS_URL);
export const closers: (() => unknown)[] = [];
beforeAll(() => redis.connect());
afterAll(async () => {
  for (const stop of closers.splice(0)) await stop();
  await redis.quit();
  await close();
});

export const USD = 1_000_000n;
export const usd = (n: number) => String(BigInt(n) * USD);

/** The real gatekeeper and payment service on local ports, one organization, and an MCP client on the server. */
export async function world(options: { mandate?: Partial<Mandate>; limit?: bigint; fetch?: typeof fetch; config?: Partial<Config> } = {}) {
  const ledger = createLedger({ db });
  const orgId = await ledger.createOrganization({ name: 'mcp' });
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

  const gate = gatekeeper({
    db, ledger, store: unlockStore(redis), verifier: { verify: async () => ({ verdict: 'MATCH', flags: [], reason: 'ok' }) },
  });
  const pay = paymentService({ db, ledger, walletKey: generatePrivateKey() });
  const listen = async (app: typeof gate) => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    closers.push(() => app.close());
    return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  };
  const config: Config = {
    orgId, agentDid: did, agentKeyPem: agentKeys.privateKeyPem,
    gatekeeperUrl: await listen(gate), paymentUrl: await listen(pay), proxyUrl: 'http://127.0.0.1:4007', localHosts: [], ...options.config,
  };
  const { client, tool, results } = await connect(config, options.fetch);
  const paid = () => db.select().from(payments).where(eq(payments.orgId, orgId));

  return { ledger, orgId, mandateId, principalId, principalKeys, agentKeys, did, config, client, tool, results, paid };
}

/** An MCP client on a fresh server for `config`. Every result's text is kept in `results`. */
export const connect = (config: Config, fetchFn?: typeof fetch) =>
  connectTo(buildServer(config, fetchFn ? { fetch: fetchFn } : {}));

export async function connectTo(server: ReturnType<typeof buildServer>) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  closers.push(() => client.close());
  const results: string[] = [];
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    results.push(text);
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* the library's own validation errors are plain text */
    }
    return { isError: result.isError === true, data, text };
  };
  return { client, tool, results };
}

export const address = () => `0x${randomBytes(20).toString('hex')}`;

/** A seller written for one test: asks for payment, then does `paid` with the signed request. */
export async function odd(paid: (header: string, res: Parameters<RequestListener>[1]) => void, options: Parameters<typeof world>[0] = {}) {
  const good = await startSeller(db, { port: 0, priceMicros: 4_000n, payTo: address() });
  closers.push(good.close);
  const required = (await fetch(good.url)).headers.get('payment-required')!;
  const headers: string[] = [];
  const server = createServer((req, res) => {
    const header = req.headers['payment-signature'];
    if (typeof header !== 'string') return void res.writeHead(402, { 'payment-required': required }).end();
    headers.push(header);
    paid(header, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const w = await world({ ...options, config: { localHosts: [host] } });
  const input = { purchaseId: randomUUID(), mandateId: w.mandateId, url: `http://${host}/data` };
  return { ...w, input, headers };
}
