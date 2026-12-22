import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildGateway, issueCode } from '@vouchcard/api-gateway';
import { createDb, intentClearances } from '@vouchcard/db';
import { TEST_APP_URL, TEST_GATEWAY_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { buildApp as buildGatekeeper } from '@vouchcard/intent-gatekeeper';
import { buildApp as buildWebhook } from '@vouchcard/jit-auth-engine/app';
import { signWebhook } from '@vouchcard/rail-adapters';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, signRequest } from '@vouchcard/mandate-dsl';
import { createRedis, unlockStore } from '@vouchcard/unlock-store';
import { eq } from 'drizzle-orm';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';

const PORT = 3100;
const CONSOLE = `http://localhost:${PORT}`;
const services = createDb(TEST_APP_URL);
const gatewayDb = createDb(TEST_GATEWAY_URL);
const redis = createRedis(TEST_REDIS_URL);
const ledger = createLedger({ db: services.db });
const principalId = randomUUID();
const did = `did:example:${randomUUID()}`;
const agentKeys = generateKeyPair();
let orgId: string;
let gatekeeperUrl: string;
let apps: { close(): Promise<unknown> }[] = [];
let web: ChildProcess;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let cdp: CDPSession;
let authenticatorId: string;

beforeAll(async () => {
  await redis.connect();
  orgId = await ledger.createOrganization({ name: 'browser' });
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: generateKeyPair().publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: 'shopper', publicKeyPem: agentKeys.publicKeyPem });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: 1_000_000_000n });

  const gatekeeper = buildGatekeeper({
    db: services.db, ledger, store: unlockStore(redis),
    verifier: { verify: async () => ({ verdict: 'MATCH', flags: [], reason: 'fits the objective' }) },
  });
  gatekeeperUrl = await gatekeeper.listen({ port: 0, host: '127.0.0.1' });
  const gateway = buildGateway({
    db: gatewayDb.db, ledger: createLedger({ db: gatewayDb.db }), redis, origin: CONSOLE, gatekeeperUrl,
  });
  const gatewayUrl = await gateway.listen({ port: 0, host: '127.0.0.1' });
  apps = [gateway, gatekeeper];

  const root = fileURLToPath(new URL('..', import.meta.url));
  web = spawn(`${root}node_modules/.bin/next`, ['dev', '-H', '127.0.0.1', '-p', String(PORT)], {
    cwd: root, stdio: 'ignore', detached: true,
    env: { ...process.env, NODE_ENV: 'development', GATEWAY_URL: gatewayUrl, NEXT_DIST_DIR: '.next-test', NEXT_TELEMETRY_DISABLED: '1' },
  });
  for (const until = Date.now() + 90_000; (await fetch(`${CONSOLE}/sign-in`).catch(() => undefined))?.status !== 200;) {
    if (Date.now() > until) throw new Error('the console did not start');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  browser = await chromium.launch();
  context = await browser.newContext();
  page = await context.newPage();
  page.setDefaultTimeout(30_000);
  cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  ({ authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true,
    },
  }));
});

afterAll(async () => {
  await browser?.close();
  // Next starts a child of its own: end the whole group this test started.
  if (web?.pid) process.kill(-web.pid, 'SIGTERM');
  await Promise.all(apps.map((app) => app.close()));
  await redis.quit();
  await services.close();
  await gatewayDb.close();
});

/** The agent asks to buy something over the approval threshold. */
async function ask(mandateId: string, description = 'Stapler') {
  await page.reload();
  const path = '/v1/intents/clear';
  const body = JSON.stringify({
    idempotencyKey: randomUUID(), mandateId, merchant: { name: 'Acme Supplies', url: 'https://acme.example' }, mcc: '5734',
    lines: [{ description, quantity: 1, unitPrice: '60000000' }], tax: '0', shipping: '0', total: '60000000',
    currency: 'USD', traceId: 't', reason: 'Needed for the office',
  });
  const timestamp = new Date().toISOString();
  const signature = signRequest({ orgId, actorId: did, method: 'POST', path, timestamp, body }, agentKeys.privateKeyPem);
  const response = await fetch(`${gatekeeperUrl}${path}`, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-org-id': orgId, 'x-agent-did': did, 'x-timestamp': timestamp, 'x-signature': signature },
  });
  const answer = (await response.json()) as { clearanceId: string; status: string };
  expect(answer.status).toBe('PENDING_APPROVAL');
  return answer.clearanceId;
}

const statusOf = async (id: string) =>
  (await services.db.select().from(intentClearances).where(eq(intentClearances.id, id)))[0]!.status;
const see = (text: string | RegExp) => page.getByText(text).first().waitFor();
const press = (name: string) => page.getByRole('button', { name, exact: true }).first().click();
const verified = (isUserVerified: boolean) => cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified });
const liveMandate = async () => (await ledger.agentMandates({ orgId, agentId: await agentId() })).mandates[0]!.mandateId;
const agentId = async () => {
  const { agentIdentities } = await import('@vouchcard/db');
  return (await services.db.select().from(agentIdentities).where(eq(agentIdentities.did, did)))[0]!.id;
};

test('127.0.0.1 is redirected to localhost', async () => {
  await page.goto(`http://127.0.0.1:${PORT}/sign-in`);
  await page.waitForURL(`${CONSOLE}/sign-in`);
});

test('register, sign in, create a mandate and approve a purchase', async () => {
  await page.goto(CONSOLE);
  await page.waitForURL(`${CONSOLE}/sign-in`);
  await page.getByLabel('Registration code').fill(await issueCode(gatewayDb.db, { orgId, principalId }, new Date()));
  await page.getByLabel('Name this passkey').fill('laptop');
  await press('Register passkey');
  await see('Passkey registered. Sign in with it.');
  await press('Sign in with passkey');
  await see('Nothing is waiting for you.');
  await see('$1000.00');

  await page.getByRole('link', { name: 'Mandates' }).click();
  await page.getByRole('combobox').selectOption({ label: 'shopper' });
  await page.getByLabel('Per purchase').fill('200');
  await page.getByLabel('Per day').fill('500');
  await page.getByLabel('Per month').fill('900');
  await page.getByLabel('Expires').fill('2099-01-01');
  await page.getByLabel('What the agent may buy').fill('Office supplies');
  await page.getByLabel('Ask me above').fill('50');
  await press('Create mandate');
  await see('Mandate created.');

  const id = await ask(await liveMandate());
  await page.getByRole('link', { name: 'Approvals' }).click();
  await see('Stapler');
  await see('https://acme.example');
  await see('$61.80');
  await press('Approve');
  await see('Approved Acme Supplies, up to $61.80.');
  expect(await statusOf(id)).toBe('APPROVED');
});

test('a cancelled touch sends nothing and the page still works', async () => {
  const id = await ask(await liveMandate());
  await see('Stapler');
  await verified(false);
  await press('Approve');
  await see('Nothing was sent.');
  expect(await statusOf(id)).toBe('PENDING_APPROVAL');
  await verified(true);
  await press('Reject');
  await see('Rejected Acme Supplies, up to $61.80.');
  expect(await statusOf(id)).toBe('REJECTED');
});

test('a purchase decided elsewhere says so', async () => {
  const id = await ask(await liveMandate());
  await see('Stapler');
  // Keep the page showing it, as if it had not refreshed yet.
  const stale = await page.evaluate(async () => (await fetch('/api/v1/approvals')).text());
  await page.route('**/api/v1/approvals', (route) => route.fulfill({ contentType: 'application/json', body: stale }));
  await services.db.update(intentClearances).set({ status: 'REJECTED' }).where(eq(intentClearances.id, id));
  await press('Approve');
  await see('This purchase was already decided or has expired.');
  expect(await statusOf(id)).toBe('REJECTED');
  await page.unroute('**/api/v1/approvals');
});

test('agent text with markup and direction characters is shown as text', async () => {
  const id = await ask(await liveMandate(), '<b>Stapler</b>‮gpj.exe');
  await see('<b>Stapler</b>?gpj.exe');
  await press('Reject');
  await see('Rejected Acme Supplies, up to $61.80.');
  expect(await statusOf(id)).toBe('REJECTED');
});

test('a purchase that goes away does not move another under the pointer', async () => {
  await page.reload();
  await see('Nothing is waiting for you.');
  const mandate = await liveMandate();
  const first = await ask(mandate, 'Pens');
  await see('Pens');
  await ask(mandate, 'Gold bars');
  await see('Gold bars');
  const second = page.getByRole('button', { name: 'Approve' }).nth(1);
  const before = await second.boundingBox();
  await services.db.update(intentClearances).set({ status: 'REJECTED' }).where(eq(intentClearances.id, first));
  await see('No longer waiting');
  expect(await second.boundingBox()).toEqual(before);
  expect(await page.getByRole('button', { name: 'Approve' }).first().isDisabled()).toBe(true);
  await press('Sign out');
  await press('Sign in with passkey');
  await see('Gold bars');
  await page.getByRole('button', { name: 'Reject' }).click();
  await see('Rejected Acme Supplies');
  await page.reload();
});

test('a list that cannot load says so instead of "nothing waiting"', async () => {
  await page.route('**/api/v1/approvals', (route) => route.abort());
  await see(/Could not load/);
  expect(await page.getByText('Nothing is waiting for you.').count()).toBe(0);
  await page.unroute('**/api/v1/approvals');
  await see('Nothing is waiting for you.');
});

test('a mandate is replaced and revoked', async () => {
  await page.getByRole('link', { name: 'Mandates' }).click();
  await press('Replace');
  await page.getByLabel('Per purchase').fill('100');
  await press('Replace mandate');
  await see('Mandate replaced.');
  await see('REVOKED');
  await press('Revoke');
  await see('Mandate revoked.');
  await expect.poll(async () => (await ledger.agentMandates({ orgId, agentId: await agentId() })).mandates.length).toBe(0);
});

test('an ended session returns to sign-in', async () => {
  await page.getByRole('link', { name: 'Approvals' }).click();
  await see('Nothing is waiting for you.');
  await context.clearCookies();
  await page.waitForURL(`${CONSOLE}/sign-in`);
});

test('removing a passkey warns about the mandates it signed', async () => {
  await press('Sign in with passkey');
  await see('Nothing is waiting for you.');
  await page.getByRole('link', { name: 'Mandates' }).click();
  await page.getByRole('combobox').selectOption({ label: 'shopper' });
  for (const [label, value] of [['Per purchase', '10'], ['Per day', '10'], ['Per month', '10'], ['Expires', '2099-01-01'], ['What the agent may buy', 'Pens']]) {
    await page.getByLabel(label!).fill(value!);
  }
  await press('Create mandate');
  await see('Mandate created.');
  await page.getByRole('link', { name: 'Passkeys' }).click();
  await press('Remove');
  await see(/stay valid until you revoke them/);
  await see('Pens');
  await press('Remove passkey');
  await see('the last passkey cannot be removed');
});

/** A purchase small enough to be approved by the rules, sent while the page is left as it is. */
async function buy(merchant: string) {
  const path = '/v1/intents/clear';
  const body = JSON.stringify({
    idempotencyKey: randomUUID(), mandateId: await liveMandate(), merchant: { name: merchant, url: 'https://shop.example' },
    mcc: '5734', lines: [{ description: 'Refill', quantity: 1, unitPrice: '2000000' }], tax: '0', shipping: '0',
    total: '2000000', currency: 'USD', traceId: 'trace-9', reason: 'The stapler is empty',
  });
  const timestamp = new Date().toISOString();
  const signature = signRequest({ orgId, actorId: did, method: 'POST', path, timestamp, body }, agentKeys.privateKeyPem);
  const response = await fetch(`${gatekeeperUrl}${path}`, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-org-id': orgId, 'x-agent-did': did, 'x-timestamp': timestamp, 'x-signature': signature },
  });
  const answer = (await response.json()) as { clearanceId: string; status: string; cardToken: string };
  expect(answer.status).toBe('APPROVED');
  return answer;
}

test('activity updates without a reload, and stays live through a quiet spell', async () => {
  await page.getByRole('link', { name: 'Activity' }).click();
  await page.evaluate(() => { (window as unknown as { kept: boolean }).kept = true; });
  await buy('Paper Palace');
  await see('Paper Palace');
  // Longer than the 30 seconds after which the console's forwarding drops a silent connection.
  await page.waitForTimeout(35_000);
  expect(await page.getByText('Not live').count()).toBe(0);
  await buy('Toner Town');
  await page.getByText('Toner Town').first().waitFor({ timeout: 10_000 });
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
}, 90_000);

test('an evidence page opens and downloads', async () => {
  const { clearanceId } = await buy('Ink Island');
  await page.getByRole('link', { name: /Ink Island/ }).click();
  await see('The agent says');
  await see('The stapler is empty');
  await see('Signature verifies');
  await see('Not signed by a person');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download' }).click()]);
  const file = JSON.parse(await readFile(await download.path(), 'utf8')) as { clearanceId: string };
  expect(file.clearanceId).toBe(clearanceId);
});

test('the ledger shows the chart, both sides of an entry, and links to evidence', async () => {
  const bought = await buy('Ledger Lane');
  const webhook = buildWebhook({ db: services.db, ledger, store: unlockStore(redis), secret: 'test-webhook-secret' });
  const payload = JSON.stringify({
    type: 'authorization.request', transaction_id: `tx_${randomUUID()}`, card_token: bought.cardToken, amount_cents: 200,
    currency: 'USD', merchant: { descriptor: 'LEDGER LANE', mcc: '5734' },
  });
  const at = new Date().toISOString();
  const charged = await webhook.inject({
    method: 'POST', url: '/webhooks/issuer/auth', payload,
    headers: { 'content-type': 'application/json', 'x-timestamp': at, 'x-signature': signWebhook('test-webhook-secret', at, payload) },
  });
  expect(charged.json()).toMatchObject({ result: 'APPROVED' });

  await page.getByRole('link', { name: 'Ledger' }).click();
  await page.getByRole('img', { name: /Available, held and owed/ }).waitFor();
  await see('RESERVE_HOLD');
  await see('AVAILABLE_CREDIT');
  await see('PENDING_AUTH_HOLDS');
  await press('90 days');
  await press('Show as table');
  await page.getByRole('table', { name: 'Balances by day' }).waitFor();
  expect(await page.getByRole('table', { name: 'Balances by day' }).getByRole('row').count()).toBe(91);
  await page.getByRole('link', { name: 'Evidence' }).first().click();
  await see('Signature verifies');
});
