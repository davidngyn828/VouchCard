import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { buildSimulator } from '@vouchcard/card-simulator';
import { buildShop } from '@vouchcard/card-simulator/shop';
import { cardTransactions, createDb } from '@vouchcard/db';
import { TEST_PROXY_URL } from '@vouchcard/db/testing';
import { buildApp, issuerClient } from '@vouchcard/enclave-proxy';
import { unlockStore } from '@vouchcard/unlock-store';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { LAUNCH_ARGS } from '../../../apps/enclave-proxy/src/egress';
import { sound } from './sound';
import {
  everyStop, gatekeeper, healthy, jobs, SECRET, settlement, USD, webhook, world, type Svc,
} from './world';

/** As the proxy runs: it cannot write. */
const readOnly = createDb(TEST_PROXY_URL, 10, { options: '-c default_transaction_read_only=on' });
const servers: FastifyInstance[] = [];
let browser: Browser;
let shop: string;
let issuer: ReturnType<typeof issuerClient>;

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  servers.push(app);
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  browser = await chromium.launch({ args: LAUNCH_ARGS });
  const authUrl = await listen(webhook(healthy));
  const eventsUrl = await listen(settlement(healthy));
  const reveal = 'test-reveal-secret';
  const issuerUrl = await listen(buildSimulator({ authUrl, eventsUrl, webhookSecret: SECRET, revealSecret: reveal }));
  issuer = issuerClient(issuerUrl, reveal);
  shop = await listen(buildShop({ chargeUrl: `${issuerUrl}/charges` }));
});
afterAll(async () => {
  for (const server of servers.reverse()) await server.close();
  await browser.close();
  await readOnly.close();
});

const proxy = ({ redis }: Svc, minutesOn = 0) => buildApp({
  db: readOnly.db, redis, store: unlockStore(redis), issuer, browser: async () => browser, waitMs: 1_000,
  shops: [shop], processors: [], now: () => new Date(Date.now() + minutesOn * 60_000),
});

describe.each([
  ['token', () => `${shop}/token-checkout?total=40.00`],
  ['autofill', () => `${shop}/checkout?total=40.00`],
] as const)('the proxy stopped during a %s checkout', (method, address) => {
  test('a second call ends in a definite answer that matches the books', async () => {
    const stops = await everyStop(async (m) => {
      const w = await world();
      const { body } = await w.clear(gatekeeper(healthy), {
        ...w.request(40), idempotencyKey: randomUUID(), merchant: { name: 'Acme Supplies', url: shop },
      });
      const input = { clearanceId: body.clearanceId, checkoutUrl: address(), method };
      let told: any;
      return {
        act: () => w.checkout(proxy(m), input),
        recover: async () => {
          told = (await w.checkout(proxy(healthy), input)).body;
          // Sent or not, nobody can say yet: once the clearance has run out, somebody can.
          if (told.status === 'unknown') told = (await w.checkout(proxy(healthy, 10), input, new Date(Date.now() + 10 * 60_000))).body;
          await jobs(20);
        },
        check: async () => {
          expect(['paid', 'declined'], JSON.stringify(told)).toContain(told.status);
          const charges = await healthy.db.select().from(cardTransactions).where(eq(cardTransactions.orgId, w.orgId));
          const approved = charges.filter((c) => c.state === 'AUTHORIZED');
          expect(approved).toHaveLength(told.status === 'paid' ? 1 : 0);
          const balances = await w.balances();
          expect(balances.held + balances.owed).toBe(told.status === 'paid' ? 40n * USD : 0n);
          // The proxy ends the unlock of an attempt it gives up on.
          await sound(w.orgId, { ended: told.status === 'declined' ? [body.clearanceId] : [] });
        },
      };
    });
    expect(stops).toBeGreaterThanOrEqual(1);
  });
});
