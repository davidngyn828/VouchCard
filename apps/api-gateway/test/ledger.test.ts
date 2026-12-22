import { randomUUID } from 'node:crypto';
import { createDb, ledgerTransactions } from '@vouchcard/db';
import { TEST_ADMIN_URL } from '@vouchcard/db/testing';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair } from '@vouchcard/mandate-dsl';
import { beforeAll, describe, expect, test } from 'vitest';
import type { LedgerItem } from '../src/ledger';
import { db, gateway, get, principal, session, type Gateway } from './helpers';
import { ask, charges, gatekeeper, mandateFor, world } from './world';

let url: string;
let app: Gateway;
beforeAll(async () => {
  url = await gatekeeper();
  app = gateway({ gatekeeperUrl: url });
});

const page = async (headers: Record<string, string>, before?: string) =>
  (await get(app, `/v1/ledger${before ? `?before=${before}` : ''}`, headers)).json() as { items: LedgerItem[]; next: string | null };
const history = async (headers: Record<string, string>, query = '') =>
  (await get(app, `/v1/ledger/history${query}`, headers)).json() as { points: Record<string, string>[] };

/** A purchase charged in two parts and partly refunded, then repaid. */
async function busy() {
  const w = await world(app);
  const mandate = mandateFor(w.principalId, w.did);
  await w.create(mandate);
  const bought = await ask(url, w, mandate.mandate_id, 40);
  const card = charges(bought);
  const { id } = await card.auth(40);
  await card.capture(id, 25, false);
  await card.reversal(id);
  await card.refund(5);
  await w.ledger.repayBalance({ orgId: w.orgId, idempotencyKey: randomUUID(), amount: 7_000_000n, paymentRef: `bank:${randomUUID()}` });
  return { w, bought, mandate };
}

describe('the ledger', () => {
  test('each transaction shows both sides and what it was', async () => {
    const { w, bought } = await busy();
    const { items } = await page(w.headers);
    expect(items.length).toBeGreaterThanOrEqual(6);
    for (const item of items.filter((i) => i.status === 'POSTED')) {
      const side = (direction: string) =>
        item.entries.filter((e) => e.direction === direction).reduce((sum, e) => sum + BigInt(e.amount), 0n);
      expect(side('DEBIT')).toBe(side('CREDIT'));
      expect(item.entries.length).toBeGreaterThanOrEqual(2);
    }
    const byType = (type: string) => items.find((i) => i.type === type)!;
    expect(byType('CAPTURE_PARTIAL')).toMatchObject({ description: 'ACME SUPPLIES #12', clearanceId: bought.clearanceId, amount: '25000000' });
    expect(byType('REFUND')).toMatchObject({ clearanceId: bought.clearanceId });
    expect(byType('RESERVE_HOLD')).toMatchObject({ description: null, clearanceId: bought.clearanceId });
    expect(byType('REPAY_BALANCE')).toMatchObject({ clearanceId: null });
    expect(JSON.stringify(items)).not.toContain(bought.cardToken);
  });

  test('a refused transaction is shown with its reasons and no entries', async () => {
    const { w, mandate } = await busy();
    await w.ledger.reserveHold({
      orgId: w.orgId, idempotencyKey: randomUUID(), mandateId: mandate.mandate_id, agentDid: w.did,
      amount: 900_000_000n, currency: 'USD', mcc: '5734', firstTimeMerchant: false,
    });
    const [newest] = (await page(w.headers)).items;
    expect(newest).toMatchObject({ status: 'REJECTED', entries: [] });
    expect(newest!.reasons).toContain('OVER_PER_TX');
  });

  test('the line is shared, the links are not', async () => {
    const { w } = await busy();
    const colleague = await session(app, { orgId: w.orgId, principalId: await principal(w.orgId) });
    const mine = (await page(w.headers)).items;
    const theirs = (await page(colleague.headers)).items;
    expect(theirs.map((i) => i.id)).toEqual(mine.map((i) => i.id));
    expect(theirs.every((i) => i.clearanceId === null)).toBe(true);
  });

  test('pages neither skip nor repeat, even where times are equal', async () => {
    const w = await session(app);
    const admin = createDb(TEST_ADMIN_URL, 1);
    const row = (createdAt: Date) => ({
      orgId: w.orgId, idempotencyKey: randomUUID(), requestHash: 'h', type: 'RESERVE_HOLD', status: 'REJECTED' as const,
      amountMicros: 1n, spendAt: createdAt, createdAt,
    });
    const same = new Date(Date.now() - 1000);
    await admin.db.insert(ledgerTransactions).values([
      ...Array.from({ length: 60 }, () => row(same)),
      ...Array.from({ length: 60 }, (_, i) => row(new Date(same.getTime() - 1000 - i))),
    ]);
    await admin.close();
    const seen: string[] = [];
    let next: string | null | undefined;
    let pages = 0;
    do {
      const got = await page(w.headers, next ?? undefined);
      seen.push(...got.items.map((i) => i.id));
      next = got.next;
      pages++;
    } while (next);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe(121); // and the credit limit
  });

  test("another organization's cursor, or nonsense, is 404", async () => {
    const { w } = await busy();
    const other = await session(app);
    const [first] = (await page(w.headers)).items;
    expect((await get(app, `/v1/ledger?before=${first!.id}`, other.headers)).statusCode).toBe(404);
    expect((await get(app, '/v1/ledger?before=nope', w.headers)).statusCode).toBe(404);
    expect((await get(app, '/v1/ledger')).statusCode).toBe(401);
  });
});

describe('the history', () => {
  test('the last point equals the balances', async () => {
    const { w } = await busy();
    const now = (await get(app, '/v1/overview', w.headers)).json();
    const { points } = await history(w.headers);
    expect(points).toHaveLength(30);
    expect(points.at(-1)).toEqual({ date: new Date().toISOString().slice(0, 10), ...now });
    expect(points[0]).toMatchObject({ limit: '0', available: '0', held: '0', receivable: '0' });
    expect((await history(w.headers, '?days=90')).points).toHaveLength(90);
    expect((await get(app, '/v1/ledger/history?days=7', w.headers)).statusCode).toBe(400);
  });

  test('what happened before the window is carried into it', async () => {
    const { w } = await busy();
    const later = gateway({ now: () => new Date(Date.now() + 40 * 86_400_000) });
    const { points } = (await get(later, '/v1/ledger/history', w.headers)).json();
    const now = (await get(app, '/v1/overview', w.headers)).json();
    expect(points[0]).toMatchObject(now);
  });

  test('no credit line is an empty history and ledger', async () => {
    const ledger = createLedger({ db });
    const orgId = await ledger.createOrganization({ name: 'new' });
    const principalId = randomUUID();
    await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: generateKeyPair().publicKeyPem });
    const w = await session(app, { orgId, principalId });
    const res = await get(app, '/v1/ledger/history', w.headers);
    expect([res.statusCode, res.json()]).toEqual([200, { points: [] }]);
    expect(await page(w.headers)).toEqual({ items: [], next: null });
  });
});
