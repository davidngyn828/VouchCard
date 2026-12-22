import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { bankPayments, cardEvents, cardTransactions, intentClearances, ledgerTransactions, payments as paymentRows } from '@vouchcard/db';
import { buildSimulator } from '@vouchcard/card-simulator';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { PAYMENTS_SCHEDULE_ID } from '../../../temporal/workflows/src/schedule';
import { TEST_APP_URL, TEST_PROXY_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { generatePrivateKey } from 'viem/accounts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { blocked, locked, run, start } from './processes';
import { sound } from './sound';
import { gatekeeper, healthy, jobs, payments, SECRET, settlement, USD, webhook, world } from './world';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const common = { DATABASE_URL: TEST_APP_URL, REDIS_URL: TEST_REDIS_URL };
const creditLine = 'select 1 from credit_balances where org_id = $1 for update';

/**
 * Send, wait until the service is stuck where intended, and kill it there. False if it answered first:
 * it gave up waiting before the kill reached it.
 */
async function killedWhile(
  service: Awaited<ReturnType<typeof start>>, lock: string, values: unknown[], send: () => Promise<unknown>,
) {
  return locked(lock, values, async () => {
    const sent = send().catch(() => 'no answer');
    await blocked();
    await service.kill();
    return (await sent) === 'no answer';
  });
}

describe('a real service process killed partway', () => {
  test('the gatekeeper, issuing a card', async () => {
    const w = await world();
    const env = { ...common, VERIFIER: 'fake' };
    const body = w.request(40);
    const first = await start('intent-gatekeeper', 4701, env);
    expect(await killedWhile(first, 'lock table virtual_cards in exclusive mode', [], () => w.clear(first.app, body))).toBe(true);
    const [row] = await healthy.db.select().from(intentClearances).where(eq(intentClearances.orgId, w.orgId));
    expect(row!.status).toBe('PROCESSING');

    const again = await start('intent-gatekeeper', 4701, env);
    expect((await w.clear(again.app, body)).status).toBe(409);
    await jobs(6);
    expect((await w.clear(again.app, body)).body).toMatchObject({ status: 'DENIED', reasons: ['INTERRUPTED'] });
    expect((await w.clear(again.app, { ...body, idempotencyKey: randomUUID() })).body.status).toBe('APPROVED');
    await sound(w.orgId);
    await again.kill();
  });

  test('the card webhook, placing a hold', async () => {
    const env = { ...common, WEBHOOK_SECRET: SECRET };
    // The webhook waits only 500 ms for a lock and then declines. A kill that comes later than that
    // has tested nothing, so it is tried again with another purchase.
    const stopped = async (tries: number) => {
      const w = await world();
      const auth = w.authorization(await w.approved(40), `tx_${randomUUID()}`, 40);
      const first = await start('jit-auth-engine', 4702, env);
      if (await killedWhile(first, creditLine, [w.orgId], () => w.charge(first.app, auth))) return { w, auth };
      if (tries === 1) throw new Error('the webhook always answered before it could be killed');
      return stopped(tries - 1);
    };
    const { w, auth } = await stopped(5);
    const [row] = await healthy.db.select().from(cardTransactions).where(eq(cardTransactions.orgId, w.orgId));
    expect(row!.state).toBe('PENDING');

    const again = await start('jit-auth-engine', 4702, env);
    expect((await w.charge(again.app, auth)).body.result).toBe('DECLINED');
    await jobs(20);
    expect(await w.balances()).toMatchObject({ held: 0n, owed: 0n });
    await sound(w.orgId);
    await again.kill();
  });

  test('settlement, posting a capture', async () => {
    const w = await world();
    const env = { ...common, WEBHOOK_SECRET: SECRET };
    const purchase = await w.held(100);
    const capture = purchase.event('capture', { amount_cents: 10_000 });
    const first = await start('settlement-service', 4703, env);
    expect(await killedWhile(first, creditLine, [w.orgId], () => w.send(first.app, capture))).toBe(true);
    const [row] = await healthy.db.select().from(cardEvents).where(eq(cardEvents.eventId, capture.event_id));
    expect(row!.outcome).toBeNull();

    const again = await start('settlement-service', 4703, env);
    expect((await w.send(again.app, capture)).status).toBe(200);
    await jobs(20);
    expect(await w.balances()).toMatchObject({ held: 0n, owed: 100n * USD });
    await sound(w.orgId);
    await again.kill();
  });

  test('billing, posting a repayment', async () => {
    const w = await world();
    const env = { ...common, BANK_WEBHOOK_SECRET: SECRET };
    const purchase = await w.held(100);
    const settlement = await start('settlement-service', 4703, { ...common, WEBHOOK_SECRET: SECRET });
    await w.send(settlement.app, purchase.event('capture', { amount_cents: 10_000 }));
    await settlement.kill();
    const bank = { payment_ref: randomUUID(), org_id: w.orgId, amount_cents: 10_000 };
    const first = await start('billing-service', 4704, env);
    expect(await killedWhile(first, creditLine, [w.orgId], () => w.repay(first.app, bank))).toBe(true);
    expect(await healthy.db.select().from(bankPayments).where(eq(bankPayments.orgId, w.orgId))).toHaveLength(1);
    const posted = await healthy.db.select().from(ledgerTransactions)
      .where(eq(ledgerTransactions.idempotencyKey, `bank:${bank.payment_ref}`));
    expect(posted).toEqual([]);

    // The bank never sends it again: the sweep is what posts it.
    await jobs(20);
    expect(await w.balances()).toMatchObject({ held: 0n, owed: 0n });
    await sound(w.orgId);
  });

  test('the payment service, reserving', async () => {
    const w = await world();
    const env = { ...common, WALLET_PRIVATE_KEY: generatePrivateKey() };
    const { body } = w.micro();
    const first = await start('payment-service', 4705, env);
    expect(await killedWhile(first, creditLine, [w.orgId], () => w.pay(first.app, body))).toBe(true);
    const [row] = await healthy.db.select().from(paymentRows).where(eq(paymentRows.orgId, w.orgId));
    expect(row!.state).toBe('RECEIVED');

    const again = await start('payment-service', 4705, env);
    expect((await w.pay(again.app, body)).status).toBe(409);
    await jobs(20);
    expect((await w.pay(again.app, body)).body.state).toBe('FREED');
    expect(await w.balances()).toMatchObject({ held: 0n, owed: 0n });
    await sound(w.orgId);
    await again.kill();
  });

  test('the Temporal worker, billing a payment', { timeout: 300_000 }, async () => {
    const temporal = await TestWorkflowEnvironment.createLocal();
    try {
      const w = await world();
      const purchase = w.micro();
      await purchase.settle((await w.pay(payments(healthy), purchase.body)).body.paymentSignature);
      const env = { ...common, TEMPORAL_ADDRESS: temporal.address };
      const schedule = temporal.client.schedule.getHandle(PAYMENTS_SCHEDULE_ID);
      const state = async () =>
        (await healthy.db.select().from(paymentRows).where(eq(paymentRows.orgId, w.orgId)))[0]!.state;
      await locked(creditLine, [w.orgId], async () => {
        const first = run('temporal/workflows', 'src/worker.ts', env);
        // The worker creates the schedules as it starts.
        await expect.poll(() => schedule.describe().then(() => true, () => false), { timeout: 30_000 }).toBe(true);
        // Its own timer starts the run: one triggered by hand is not counted against the next.
        await expect.poll(async () => (await schedule.describe()).info.numActionsTaken, { timeout: 90_000 }).toBe(1);
        await blocked();
        await first.kill();
      });
      expect(await state()).toBe('SIGNED');

      const again = run('temporal/workflows', 'src/worker.ts', env);
      // Nothing is triggered by hand: the dead worker must be noticed and its job run again.
      await expect.poll(state, { timeout: 90_000, interval: 1_000 }).toBe('PAID');
      expect(await w.balances()).toMatchObject({ held: 0n, owed: 4_000n });
      await sound(w.orgId);
      await again.kill();
    } finally {
      await temporal.teardown();
    }
  });

  test('the enclave proxy, after the shop has charged the card', async () => {
    const reveal = 'r';
    const events = settlement(healthy);
    const auth = webhook(healthy);
    await auth.listen({ port: 0, host: '127.0.0.1' });
    await events.listen({ port: 0, host: '127.0.0.1' });
    const address = (app: { server: { address(): unknown } }) => `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const simulator = buildSimulator({ authUrl: address(auth), eventsUrl: address(events), webhookSecret: SECRET, revealSecret: reveal });
    let charged!: () => void;
    const done = new Promise<void>((resolve) => (charged = resolve));
    // A shop that charges the token it was sent and never says so.
    const shop = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', async () => {
        await simulator.inject({
          method: 'POST', url: '/charges',
          payload: { cardToken: JSON.parse(body).cardToken, amountCents: 4_000, merchant: { descriptor: 'ACME SUPPLIES', mcc: '5734' } },
        });
        charged();
      });
    });
    await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
    const env = {
      PROXY_DATABASE_URL: TEST_PROXY_URL, REDIS_URL: TEST_REDIS_URL, PROXY_SHOPS: origin, CARD_REVEAL_SECRET: reveal,
    };
    const w = await world();
    const clearance = await w.clear(gatekeeper(healthy), { ...w.request(40), merchant: { name: 'Acme Supplies', url: origin } });
    const input = { clearanceId: clearance.body.clearanceId, checkoutUrl: `${origin}/pay`, method: 'token' };

    const first = await start('enclave-proxy', 4706, env);
    const unanswered = w.checkout(first.app, input).catch(() => 'no answer');
    await done;
    await first.kill();
    expect(await unanswered).toBe('no answer');
    shop.closeAllConnections();
    shop.close();

    const again = await start('enclave-proxy', 4706, env);
    expect((await w.checkout(again.app, input)).body).toEqual({ status: 'paid' });
    await jobs(20);
    expect(await w.balances()).toMatchObject({ held: 0n, owed: 40n * USD });
    await sound(w.orgId);
    await again.kill();
    await simulator.close();
    await auth.close();
    await events.close();
  });

  test('the enclave proxy, after the card token was sent', async () => {
    let received!: () => void;
    const sent = new Promise<void>((resolve) => (received = resolve));
    // A shop that takes the token and never answers.
    const shop = createServer(() => received());
    await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
    const env = {
      PROXY_DATABASE_URL: TEST_PROXY_URL, REDIS_URL: TEST_REDIS_URL, PROXY_SHOPS: origin, CARD_REVEAL_SECRET: 'r',
    };
    const w = await world();
    const clearance = await w.clear(gatekeeper(healthy), {
      ...w.request(40), merchant: { name: 'Acme Supplies', url: origin },
    });
    const input = { clearanceId: clearance.body.clearanceId, checkoutUrl: `${origin}/pay`, method: 'token' };

    const first = await start('enclave-proxy', 4706, env);
    const unanswered = w.checkout(first.app, input).catch(() => 'no answer');
    await sent;
    await first.kill();
    expect(await unanswered).toBe('no answer');
    shop.closeAllConnections();
    shop.close();

    const again = await start('enclave-proxy', 4706, env);
    // The clearance has run out: nothing was charged, and now nothing can be.
    await healthy.db.update(intentClearances).set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(intentClearances.id, input.clearanceId));
    expect((await w.checkout(again.app, input)).body).toEqual({ status: 'declined', reasons: ['NOT_CHARGED'] });
    await jobs(20);
    await sound(w.orgId);
    await again.kill();
  });
});
