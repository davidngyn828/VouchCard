import { createHash, randomUUID } from 'node:crypto';
import { agentIdentities, decisionTimings, payments } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, test, vi } from 'vitest';
import type { ActivityItem } from '../src/activity';
import { gateway, get, post, principal, redis, session, type Gateway } from './helpers';
import { ask, charges, gatekeeper, mandateFor, services, world } from './world';

const TOKEN = `tok_${'ab'.repeat(32)}`;
let url: string;
let app: Gateway;
beforeAll(async () => {
  url = await gatekeeper();
  app = gateway({ gatekeeperUrl: url });
});

async function shopper(through = app) {
  const w = await world(through);
  const mandate = mandateFor(w.principalId, w.did);
  expect((await w.create(mandate)).statusCode).toBe(200);
  const [agent] = await services.db.select().from(agentIdentities).where(eq(agentIdentities.orgId, w.orgId));
  return { ...w, mandateId: mandate.mandate_id, agentId: agent!.id, buy: (dollars = 40) => ask(url, w, mandate.mandate_id, dollars) };
}
type Shopper = Awaited<ReturnType<typeof shopper>>;

const read = async (headers: Record<string, string>) => (await get(app, '/v1/activity', headers)).json() as {
  items: ActivityItem[]; times: { median: number | null; p99: number | null; count: number };
};
const items = async (w: { headers: Record<string, string> }) => (await read(w.headers)).items;
const payment = (w: Shopper, header: string | null = null) => ({
  orgId: w.orgId, agentId: w.agentId, mandateId: w.mandateId, idempotencyKey: randomUUID(), requestHash: 'h',
  network: 'base', asset: 'usdc', payer: 'me', payTo: 'data.example', amountMicros: 20_000n, nonce: randomUUID(),
  validBefore: new Date(), state: 'REFUSED' as const, reasons: ['REVOKED'], header,
});

describe('activity', () => {
  test('a purchase and what followed are listed newest first', async () => {
    const w = await shopper();
    const bought = await w.buy();
    const card = charges(bought);
    const { id, result } = await card.auth(40);
    expect(result).toBe('APPROVED');
    await card.capture(id, 40);
    await vi.waitFor(async () => expect((await items(w)).filter((i) => i.ms !== null)).toHaveLength(2));
    const list = await items(w);
    expect(list.map((i) => [i.kind, i.outcome, i.amount, i.clearanceId])).toEqual([
      ['CAPTURE', 'POSTED', '40000000', bought.clearanceId],
      ['AUTHORIZATION', 'APPROVED', '40000000', bought.clearanceId],
      ['PURCHASE', 'APPROVED', '40000000', bought.clearanceId],
    ]);
    expect(list.map((i) => i.ms === null)).toEqual([true, false, false]);
    expect(list.map((i) => i.merchant)).toEqual(['Acme Supplies', 'ACME SUPPLIES #12', 'Acme Supplies']);
  });

  test('refused, timed-out and micro-payment items appear', async () => {
    const w = await shopper();
    const bought = await w.buy();
    await charges(bought).auth(150);
    await services.db.insert(decisionTimings).values({
      orgId: w.orgId, kind: 'AUTHORIZATION', ref: `tx_${randomUUID()}`, clearanceId: bought.clearanceId, outcome: 'TIMED_OUT', ms: 1000,
    });
    await services.db.insert(payments).values(payment(w));
    await vi.waitFor(async () => {
      const list = await items(w);
      expect(list.find((i) => i.outcome === 'DECLINED')).toMatchObject({ kind: 'AUTHORIZATION', reasons: ['OVER_MAXIMUM'] });
    });
    const list = await items(w);
    expect(list.find((i) => i.outcome === 'TIMED_OUT')).toMatchObject({ kind: 'AUTHORIZATION', merchant: 'Acme Supplies', ms: 1000, amount: null });
    expect(list.find((i) => i.kind === 'MICRO_PAYMENT')).toMatchObject({
      outcome: 'REFUSED', merchant: 'data.example', amount: '20000', clearanceId: null, reasons: ['REVOKED'],
    });
  });

  test("settlement's closing rows are not listed", async () => {
    const w = await shopper();
    const card = charges(await w.buy());
    await card.capture(`tx_${randomUUID()}`, 40);
    expect((await items(w)).map((i) => i.kind)).toEqual(['CAPTURE', 'PURCHASE']);
  });

  test('a refused or timed-out charge stays listed after settlement closes its authorization', async () => {
    const w = await shopper();
    const bought = await w.buy();
    const card = charges(bought);
    const refused = await card.auth(150);
    const lost = `tx_${randomUUID()}`;
    await services.db.insert(decisionTimings).values({
      orgId: w.orgId, kind: 'AUTHORIZATION', ref: lost, clearanceId: bought.clearanceId, outcome: 'TIMED_OUT', ms: 1000,
    });
    await vi.waitFor(async () => expect((await items(w)).filter((i) => i.kind === 'AUTHORIZATION')).toHaveLength(2));
    await card.reversal(refused.id);
    await card.reversal(lost);
    expect((await items(w)).filter((i) => i.kind === 'AUTHORIZATION').map((i) => i.outcome).sort()).toEqual(['DECLINED', 'TIMED_OUT']);
  });

  test("a capture naming another card's authorization is listed under its own purchase", async () => {
    const w = await shopper();
    const first = await w.buy();
    const second = await w.buy();
    const { id } = await charges(first).auth(40);
    await charges(second).capture(id, 40);
    expect((await items(w)).find((i) => i.kind === 'CAPTURE')!.clearanceId).toBe(second.clearanceId);
  });

  test('another principal and another organization see none of it', async () => {
    const w = await shopper();
    const bought = await w.buy();
    const card = charges(bought);
    await card.capture((await card.auth(40)).id, 40);
    await services.db.insert(payments).values(payment(w));
    const colleague = await session(app, { orgId: w.orgId, principalId: await principal(w.orgId) });
    const stranger = await session(app);
    expect(await items(colleague)).toEqual([]);
    expect(await items(stranger)).toEqual([]);
    expect((await read(colleague.headers)).times).toEqual({ median: null, p99: null, count: 0 });
  });

  test('no response holds a card token, payment header or raw payload', async () => {
    const w = await shopper();
    const bought = await w.buy();
    const card = charges(bought);
    await card.auth(40, `ACME SUPPLIES ${TOKEN}`);
    await card.refund(1);
    await services.db.insert(payments).values({ ...payment(w, 'SECRET-PAYMENT-HEADER'), state: 'FREED' });
    const { body } = await get(app, '/v1/activity', w.headers);
    expect(body).toContain('ACME SUPPLIES tok_…');
    for (const secret of [bought.cardToken!, TOKEN, 'SECRET-PAYMENT-HEADER', 'card_token']) expect(body).not.toContain(secret);
  });

  test("card times are the principal's own, over the last day", async () => {
    const w = await shopper();
    const bought = await w.buy();
    await services.db.insert(decisionTimings).values([10, 20, 900].map((ms) => ({
      orgId: w.orgId, kind: 'AUTHORIZATION' as const, ref: randomUUID(), clearanceId: bought.clearanceId, outcome: 'ANSWERED' as const, ms,
    })));
    expect((await read(w.headers)).times).toEqual({ median: 20, p99: 900, count: 3 });
  });

  test('without a session it is 401', async () => {
    expect((await get(app, '/v1/activity')).statusCode).toBe(401);
    expect((await get(app, '/v1/activity/stream')).statusCode).toBe(401);
  });
});

describe('the stream', () => {
  async function open(w: Shopper, through: Gateway, address: string) {
    const controller = new AbortController();
    const response = await fetch(`${address}/v1/activity/stream`, { headers: w.headers, signal: controller.signal });
    const messages: { items: ActivityItem[] }[] = [];
    let ended = false;
    void (async () => {
      let text = '';
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        const parts = (text + chunk).split('\n\n');
        text = parts.pop()!;
        for (const part of parts) if (part.startsWith('data: ')) messages.push(JSON.parse(part.slice(6)));
      }
      ended = true;
    })().catch(() => { ended = true; });
    return { response, messages, ended: () => ended, abort: () => controller.abort() };
  }
  const until = (check: () => void) => vi.waitFor(check, { timeout: 5000 });
  const rest = () => new Promise((resolve) => setTimeout(resolve, 200));

  async function serving() {
    const through = gateway({ gatekeeperUrl: url, streamEveryMs: 20 });
    const address = await through.listen({ port: 0, host: '127.0.0.1' });
    return { through, address };
  }

  test('sends on every change and only then', async () => {
    const { through, address } = await serving();
    const w = await shopper();
    const other = await shopper();
    const stream = await open(w, through, address);
    expect(stream.response.headers.get('content-type')).toContain('text/event-stream');
    expect(stream.response.headers.get('cache-control')).toContain('no-transform');
    await until(() => expect(stream.messages).toHaveLength(1));
    await other.buy();
    await rest();
    expect(stream.messages).toHaveLength(1);

    await w.buy(60);
    await until(() => expect(stream.messages.at(-1)!.items[0]).toMatchObject({ outcome: 'PENDING_APPROVAL' }));
    await rest();
    const sent = stream.messages.length;
    await rest();
    expect(stream.messages).toHaveLength(sent);

    // A change of status alone, with no new row.
    const { intentClearances } = await import('@vouchcard/db');
    await services.db.update(intentClearances).set({ status: 'REJECTED' }).where(eq(intentClearances.orgId, w.orgId));
    await until(() => expect(stream.messages.at(-1)!.items[0]).toMatchObject({ outcome: 'REJECTED' }));
    stream.abort();
    await through.close();
  });

  test('ends when the session does', async () => {
    const { through, address } = await serving();
    const w = await shopper();
    const stream = await open(w, through, address);
    await until(() => expect(stream.messages).toHaveLength(1));
    await post(app, '/v1/signout', undefined, w.headers);
    await until(() => expect(stream.ended()).toBe(true));
    await w.buy();
    expect(stream.messages).toHaveLength(1);
    await through.close();
  });

  test('nothing is sent once the session has ended, even mid-read', async () => {
    const w = await shopper();
    let reads = 0;
    // Signs out while the first list is being read: the clock is consulted on the way.
    const through = gateway({
      gatekeeperUrl: url, streamEveryMs: 20,
      now: () => {
        if (++reads === 2) void redis.del(`session:${createHash('sha256').update(w.headers.cookie.split('=')[1]!).digest('hex')}`);
        return new Date();
      },
    });
    const address = await through.listen({ port: 0, host: '127.0.0.1' });
    const stream = await open(w, through, address);
    await until(() => expect(stream.ended()).toBe(true));
    expect(stream.messages).toEqual([]);
    await through.close();
  });

  test('one session cannot hold open any number of streams', async () => {
    const { through, address } = await serving();
    const w = await shopper();
    const held = [];
    for (let i = 0; i < 5; i++) held.push(await open(w, through, address));
    expect(held.map((s) => s.response.status)).toEqual([200, 200, 200, 200, 200]);
    const sixth = await open(w, through, address);
    expect(sixth.response.status).toBe(429);
    held[0]!.abort();
    await until(async () => expect((await open(w, through, address)).response.status).toBe(200));
    await through.close();
  });

  test('closing the gateway ends open streams', async () => {
    const { through, address } = await serving();
    const stream = await open(await shopper(), through, address);
    await until(() => expect(stream.messages).toHaveLength(1));
    await through.close();
    await until(() => expect(stream.ended()).toBe(true));
  });
});
