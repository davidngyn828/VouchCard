import { randomUUID } from 'node:crypto';
import { hashRequest } from '@vouchcard/mandate-dsl';
import { cardTransactions, intentClearances, virtualCards } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { call, db, store, usd, USD, world } from './helpers';

const rows = (orgId: string) => db.select().from(intentClearances).where(eq(intentClearances.orgId, orgId));
const cards = (orgId: string) => db.select().from(virtualCards).where(eq(virtualCards.orgId, orgId));

describe('clearance', () => {
  test('approves a matching cart and writes one unlock at total + 3%', async () => {
    const w = await world();
    const res = await w.clear();
    expect(res.statusCode).toBe(200);
    const view = res.json();
    expect(view).toMatchObject({ status: 'APPROVED', reasons: [], maxAmount: usd(412) });
    expect(await store.get(view.cardToken)).toMatchObject({
      orgId: w.orgId, mandateId: w.mandateId, agentDid: w.did, maxMicros: usd(412), merchant: 'ACMESUPPLIES',
      firstTimeMerchant: true, clearanceId: view.clearanceId,
    });
    expect(await cards(w.orgId)).toHaveLength(1);
  });

  test('the buffer is checked against the per-transaction limit', async () => {
    const w = await world({ mandate: { max_per_tx: usd(400) } });
    expect((await w.clear()).json()).toMatchObject({ status: 'DENIED', reasons: ['OVER_PER_TX'] });
    expect(w.verifier.calls).toBe(0);
  });

  test('the buffer is checked against the approval threshold', async () => {
    const w = await world({ mandate: { escalation: { amount_over: usd(250) } } });
    const view = (await w.clear(w.request(249))).json();
    expect(view).toMatchObject({ status: 'PENDING_APPROVAL', reasons: ['ESCALATE_AMOUNT'] });
    expect(view.cardToken).toBeUndefined();
    expect(await cards(w.orgId)).toHaveLength(0);
  });

  test.each<[string, Parameters<typeof world>[0], object, string]>([
    ['an expired mandate', { mandate: { expires_at: '2020-01-01T00:00:00Z' } }, {}, 'EXPIRED'],
    ['a blocked category', {}, { mcc: '7995' }, 'MCC_BLOCKED'],
    ['no credit', { limit: 1n * USD }, {}, 'INSUFFICIENT_CREDIT'],
    ['an unknown mandate', {}, { mandateId: randomUUID() }, 'MANDATE_NOT_FOUND'],
  ])('denies %s before calling the verifier', async (_name, options, overrides, reason) => {
    const w = await world(options);
    expect((await w.clear(w.request(400, overrides))).json()).toMatchObject({ status: 'DENIED', reasons: [reason] });
    expect(w.verifier.calls).toBe(0);
  });

  test('denies a revoked mandate', async () => {
    const w = await world();
    await w.ledger.revokeMandate({ orgId: w.orgId, mandateId: w.mandateId });
    expect((await w.clear()).json()).toMatchObject({ status: 'DENIED', reasons: ['REVOKED'] });
  });

  test("denies another agent's mandate", async () => {
    const w = await world();
    const other = await world();
    expect((await w.clear(w.request(400, { mandateId: other.mandateId }))).json().reasons).toEqual(['MANDATE_NOT_FOUND']);
  });

  test.each<[string, any, string, string]>([
    ['mismatch', { verdict: 'MISMATCH', flags: ['gift_card'], reason: 'r' }, 'DENIED', 'CART_MISMATCH'],
    ['unsure', { verdict: 'UNSURE', flags: [], reason: 'r' }, 'PENDING_APPROVAL', 'CART_UNSURE'],
    ['error', () => Promise.reject(new Error('boom')), 'DENIED', 'VERIFIER_FAILED'],
    ['timeout', () => new Promise(() => {}), 'DENIED', 'VERIFIER_FAILED'],
  ])('verifier %s', async (_name, answer, status, reason) => {
    const w = await world();
    w.verifier.answer = answer;
    expect((await w.clear()).json()).toMatchObject({ status, reasons: [reason] });
    expect(await cards(w.orgId)).toHaveLength(0);
  });

  const line = (o: object) => ({ lines: [{ description: 'Monitor', quantity: 1, unitPrice: usd(400), ...o }] });
  test.each<[string, object]>([
    ['a cart that does not add up', { total: usd(401) }],
    ['quantity 0', line({ quantity: 0 })],
    ['a negative price', line({ unitPrice: '-1' })],
    ['201 lines', { lines: Array.from({ length: 201 }, () => ({ description: 'x', quantity: 1, unitPrice: '0' })) }],
    ['a generic merchant', { merchant: { name: 'Store', url: 'https://x.example' } }],
    ['a numeric total', { total: 400000000 }],
    ['an extra field', { pan: '1' }],
    ['a card number in a description', line({ description: 'card 4242 4242 4242 4242' })],
    ['a card number in the url', { merchant: { name: 'Acme Supplies', url: 'https://x/?n=4242424242424242' } }],
    ['a card number in the trace id', { traceId: '4242-4242-4242-4242' }],
  ])('400 for %s', async (_name, overrides) => {
    const w = await world();
    const res = await w.clear(w.request(400, overrides));
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('4242');
    expect(w.verifier.calls).toBe(0);
    expect(await rows(w.orgId)).toHaveLength(0);
  });

  test('same key returns the same clearance; a changed cart is refused', async () => {
    const w = await world();
    const body = w.request();
    const first = (await w.clear(body)).json();
    expect((await w.clear(body)).json()).toEqual(first);
    expect((await w.clear({ ...w.request(300), idempotencyKey: body.idempotencyKey })).statusCode).toBe(422);
    expect(w.verifier.calls).toBe(1);
  });

  test('10 parallel requests with one key create one clearance and one card', async () => {
    const w = await world();
    const body = w.request();
    const results = await Promise.all(Array.from({ length: 10 }, () => w.clear(body)));
    for (const r of results) expect([200, 409]).toContain(r.statusCode);
    expect(await rows(w.orgId)).toHaveLength(1);
    expect(await cards(w.orgId)).toHaveLength(1);
  });

  test('a merchant stops being first-time after an authorized charge', async () => {
    const w = await world();
    const first = (await w.clear()).json();
    const [card] = await cards(w.orgId);
    await db.insert(cardTransactions).values({
      orgId: w.orgId, cardId: card!.id, clearanceId: first.clearanceId, issuerProvider: 'simulated',
      issuerTxId: randomUUID(), state: 'AUTHORIZED', fingerprint: 'f', mcc: '5734', merchantDescriptor: 'ACME',
      amountMicros: 1n, payload: {},
    });
    const second = (await w.clear()).json();
    expect((await store.get(second.cardToken))!.firstTimeMerchant).toBe(false);
  });
});

describe('authentication', () => {
  test.each(['no signature', 'stale', 'wrong key', 'agent without key', 'replayed to another org'])('401: %s', async (name) => {
    const w = await world();
    const other = await world();
    const body = w.request();
    let res;
    if (name === 'no signature') res = await w.app.inject({ method: 'POST', url: '/v1/intents/clear', payload: body });
    else if (name === 'stale') res = await call(w.app, 'POST', '/v1/intents/clear', body, w.agent, new Date(Date.now() - 301_000));
    else if (name === 'wrong key') res = await call(w.app, 'POST', '/v1/intents/clear', body, { ...w.agent, keys: other.agent.keys });
    else if (name === 'agent without key') {
      await w.ledger.registerAgent({ orgId: w.orgId, did: 'did:example:nokey', name: 'n' });
      res = await call(w.app, 'POST', '/v1/intents/clear', body, { ...w.agent, actor: { did: 'did:example:nokey' } });
    } else res = await call(w.app, 'POST', '/v1/intents/clear', body, { ...w.agent, orgId: other.orgId });
    expect(res.statusCode).toBe(401);
    expect(await rows(w.orgId)).toHaveLength(0);
  });
});

describe("the agent's reason", () => {
  const token = `tok_${'a'.repeat(64)}`;

  test.each([undefined, '', 'x'.repeat(501)])('a request without a usable reason is refused (%#)', async (reason) => {
    const w = await world();
    expect((await w.clear(w.request(400, { reason }))).statusCode).toBe(400);
    expect(await rows(w.orgId)).toHaveLength(0);
  });

  test.each<[string, object]>([
    ['the reason', { reason: `pay ${token}` }],
    ['the trace id', { traceId: token }],
    ['a line', { lines: [{ description: token, quantity: 1, unitPrice: usd(400) }] }],
    ['the merchant url', { merchant: { name: 'Acme Supplies', url: `https://acme.example/${token}` } }],
    ['the invoice hash', { invoiceHash: token }],
  ])('a card token in %s is refused', async (_name, overrides) => {
    const w = await world();
    const res = await w.clear(w.request(400, overrides));
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain(token);
    expect(await rows(w.orgId)).toHaveLength(0);
  });

  test('a retry that only rewords the reason is the same request', async () => {
    const w = await world();
    const body = w.request();
    const first = (await w.clear(body)).json();
    const again = await w.clear({ ...body, reason: 'Put differently' });
    expect(again.statusCode).toBe(200);
    expect(again.json().clearanceId).toBe(first.clearanceId);
    expect((await rows(w.orgId))[0]!.request).toMatchObject({ reason: body.reason });
    expect((await w.clear({ ...w.request(300), idempotencyKey: body.idempotencyKey })).statusCode).toBe(422);
  });

  test('the verifier is not told the reason, and the stored hash covers it', async () => {
    const w = await world();
    await w.clear(w.request(400, { reason: 'MARKER-only-for-people' }));
    expect(w.verifier.calls).toBe(1);
    expect(JSON.stringify(w.verifier.seen)).not.toContain('MARKER');
    const [row] = await rows(w.orgId);
    expect(row!.requestHash).toBe(hashRequest(row!.request as object));
    expect(row!.request).toMatchObject({ reason: 'MARKER-only-for-people' });
  });
});
