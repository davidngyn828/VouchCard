/**
 * Messages lost, repeated and out of order. A request that never arrives is one never sent, so what is
 * tested for loss is the answer: it is thrown away and the sender sends again.
 */
import { randomUUID } from 'node:crypto';
import { buildSimulator } from '@vouchcard/card-simulator';
import { cardTransactions } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { sound } from './sound';
import {
  billing, gatekeeper, healthy, jobs, payments, SECRET, settlement, USD, webhook, world, type World,
} from './world';

const balances = async (w: World, held: bigint, owed: bigint) =>
  expect(await w.balances()).toMatchObject({ held: held * USD, owed: owed * USD });

describe('an answer that is lost, then the message sent again', () => {
  test('a clearance', async () => {
    const w = await world();
    const body = w.request(40);
    const first = (await w.clear(gatekeeper(healthy), body)).body;
    expect((await w.clear(gatekeeper(healthy), body)).body).toEqual(first);
    await sound(w.orgId);
  });

  test('an approval', async () => {
    const w = await world({ approvalOver: 50 });
    const app = gatekeeper(healthy);
    const id = (await w.clear(app, w.request(60))).body.clearanceId;
    await w.decide(app, id, 'APPROVE');
    expect((await w.decide(app, id, 'APPROVE')).status).toBe(409);
    expect((await w.read(app, id)).status).toBe('APPROVED');
    await sound(w.orgId);
  });

  test('a card authorization, a capture and a repayment', async () => {
    const w = await world();
    const card = await w.approved(100);
    const auth = w.authorization(card, `tx_${randomUUID()}`, 100);
    const first = (await w.charge(webhook(healthy), auth)).body;
    expect((await w.charge(webhook(healthy), auth)).body).toEqual(first);
    const capture = {
      type: 'capture', event_id: `ev_${randomUUID()}`, card_token: card.cardToken, authorization_id: auth.transaction_id,
      amount_cents: 10_000,
    };
    await w.send(settlement(healthy), capture);
    await w.send(settlement(healthy), capture);
    await balances(w, 0n, 100n);
    const bank = { payment_ref: randomUUID(), org_id: w.orgId, amount_cents: 4_000 };
    await w.repay(billing(healthy), bank);
    await w.repay(billing(healthy), bank);
    await balances(w, 0n, 60n);
    await sound(w.orgId);
  });

  test('a payment', async () => {
    const w = await world();
    const { body } = w.micro();
    const first = (await w.pay(payments(healthy), body)).body;
    expect((await w.pay(payments(healthy), body)).body).toEqual(first);
    expect((await w.balances()).held).toBe(4_000n);
  });
});

describe('the same message twice at once', () => {
  const both = <T>(send: () => Promise<T>) => Promise.all([send(), send()]);

  test('a clearance makes one card', async () => {
    const w = await world();
    const body = w.request(40);
    const answers = await both(() => w.clear(gatekeeper(healthy), body));
    for (const answer of answers) expect([200, 409]).toContain(answer.status);
    const settled = (await w.clear(gatekeeper(healthy), body)).body;
    for (const answer of answers) if (answer.status === 200) expect(answer.body.clearanceId).toBe(settled.clearanceId);
    await sound(w.orgId);
  });

  test('an approval is taken once', async () => {
    const w = await world({ approvalOver: 50 });
    const app = gatekeeper(healthy);
    const id = (await w.clear(app, w.request(60))).body.clearanceId;
    const answers = await both(() => w.decide(app, id, 'APPROVE'));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    await sound(w.orgId);
  });

  test('an authorization holds once', async () => {
    const w = await world();
    const auth = w.authorization(await w.approved(100), `tx_${randomUUID()}`, 100);
    const answers = await both(() => w.charge(webhook(healthy), auth));
    const final = (await w.charge(webhook(healthy), auth)).body;
    for (const answer of answers) if (answer.body.result === 'APPROVED') expect(final.result).toBe('APPROVED');
    await jobs(20);
    await balances(w, final.result === 'APPROVED' ? 100n : 0n, 0n);
    await sound(w.orgId);
  });

  test('a capture and a repayment post once', async () => {
    const w = await world();
    const purchase = await w.held(100);
    const capture = purchase.event('capture', { amount_cents: 10_000 });
    for (const answer of await both(() => w.send(settlement(healthy), capture))) expect([200, 503]).toContain(answer.status);
    await balances(w, 0n, 100n);
    const bank = { payment_ref: randomUUID(), org_id: w.orgId, amount_cents: 4_000 };
    await both(() => w.repay(billing(healthy), bank));
    await balances(w, 0n, 60n);
    await sound(w.orgId);
  });

  test('a payment reserves once', async () => {
    const w = await world();
    const { body } = w.micro();
    for (const answer of await both(() => w.pay(payments(healthy), body))) expect([200, 409]).toContain(answer.status);
    expect((await w.balances()).held).toBe(4_000n);
  });
});

describe('messages out of order', () => {
  test.each([
    ['a capture', 'capture', { amount_cents: 10_000 }, 100n],
    ['a reversal', 'reversal', {}, 0n],
  ] as const)('%s before its authorization', async (_name, type, over, owed) => {
    const w = await world();
    const card = await w.approved(100);
    const txId = `tx_${randomUUID()}`;
    await w.send(settlement(healthy), {
      type, event_id: `ev_${randomUUID()}`, card_token: card.cardToken, authorization_id: txId, ...over,
    });
    expect((await w.charge(webhook(healthy), w.authorization(card, txId, 100))).body.result).toBe('DECLINED');
    await jobs(20);
    await balances(w, 0n, owed);
    await sound(w.orgId);
  });
});

test('an issuer that never hears an authorization answer takes the charge back', async () => {
  const w = await world();
  const card = await w.approved(40);
  const auth = webhook(healthy);
  const events = settlement(healthy);
  await auth.listen({ port: 0, host: '127.0.0.1' });
  await events.listen({ port: 0, host: '127.0.0.1' });
  const url = (app: typeof auth) => `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const simulator = buildSimulator({
    authUrl: url(auth), eventsUrl: url(events), webhookSecret: SECRET, revealSecret: 'r',
    // The authorization arrives and is decided; only the answer is lost.
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (String(input).endsWith('/auth')) throw new Error('the answer was lost');
      return response;
    },
  });
  const charged = await simulator.inject({
    method: 'POST', url: '/charges',
    payload: { cardToken: card.cardToken, amountCents: 4_000, merchant: { descriptor: 'ACME SUPPLIES', mcc: '5734' } },
  });
  expect(charged.json()).toEqual({ result: 'DECLINED', reasons: ['ISSUER_UNAVAILABLE'] });
  const state = async () =>
    (await healthy.db.select().from(cardTransactions).where(eq(cardTransactions.orgId, w.orgId)))[0]!.state;
  // The reversal is delivered without being waited for.
  await expect.poll(async () => (await w.balances()).held).toBe(0n);
  await jobs(20);
  await balances(w, 0n, 0n);
  expect(['AUTHORIZED', 'DECLINED']).toContain(await state());
  await sound(w.orgId);
  await simulator.close();
  await auth.close();
  await events.close();
});
