import { randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { usd, USD, world, type Payload } from './helpers';

const approved = { result: 'APPROVED', reasons: [] };
const declined = (...reasons: string[]) => ({ result: 'DECLINED', reasons });

describe('card authorization', () => {
  test('approves: one hold for the charged amount', async () => {
    const w = await world();
    const { token, clearanceId } = await w.cleared(412);
    expect(await w.auth(w.payload(token, 41200))).toEqual(approved);
    expect((await w.balances()).held).toBe(412n * USD);
    expect((await w.holdRows())[0]).toMatchObject({ clearanceId, amountMicros: 412n * USD });
    expect((await w.txRows())[0]).toMatchObject({ state: 'AUTHORIZED', clearanceId, holdId: (await w.holdRows())[0]!.id });
  });

  test.each<[string, number, Payload, string]>([
    ['one cent over the maximum', 41201, {}, 'OVER_MAXIMUM'],
    ['another merchant', 41200, { merchant: { descriptor: 'BEST BUY', mcc: '5734' } }, 'MERCHANT_MISMATCH'],
  ])('declines %s and leaves the unlock usable', async (_name, cents, overrides, reason) => {
    const w = await world();
    const { token } = await w.cleared(412);
    expect(await w.auth(w.payload(token, cents, overrides))).toEqual(declined(reason));
    expect(await w.holdRows()).toHaveLength(0);
    expect(await w.auth(w.payload(token))).toEqual(approved);
  });

  test('declines a token with no unlock', async () => {
    const w = await world();
    expect(await w.auth(w.payload(`tok_${randomBytes(32).toString('hex')}`))).toEqual(declined('NO_UNLOCK'));
  });

  test('declines an expired unlock', async () => {
    const w = await world();
    const { token } = await w.cleared(412, {}, 1);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await w.auth(w.payload(token))).toEqual(declined('NO_UNLOCK'));
  });

  test('a blocked real category declines with no hold and frees the unlock', async () => {
    const w = await world();
    const { token } = await w.cleared();
    const res = await w.auth(w.payload(token, 41200, { merchant: { descriptor: 'ACME SUPPLIES', mcc: '7995' } }));
    expect(res).toEqual(declined('MCC_BLOCKED'));
    expect(await w.holdRows()).toHaveLength(0);
    expect((await w.txRows())[0]).toMatchObject({ state: 'DECLINED', reasons: ['MCC_BLOCKED'] });
    expect(await w.auth(w.payload(token))).toEqual(approved);
  });

  test('a repeat returns the same answer and makes one hold', async () => {
    const w = await world();
    const { token } = await w.cleared();
    const body = w.payload(token);
    expect(await w.auth(body)).toEqual(approved);
    expect(await w.auth(body)).toEqual(approved);
    expect(await w.holdRows()).toHaveLength(1);
  });

  test('the same transaction id with a larger amount is declined', async () => {
    const w = await world();
    const { token } = await w.cleared();
    const body = w.payload(token, 100);
    await w.auth(body);
    expect(await w.auth({ ...body, amount_cents: 41200 })).toEqual(declined('TRANSACTION_CHANGED'));
    expect((await w.balances()).held).toBe(1n * USD);
  });

  test('20 concurrent copies: at most one hold, and every answer agrees', async () => {
    const w = await world();
    const { token } = await w.cleared();
    const body = w.payload(token);
    const answers = await Promise.all(Array.from({ length: 20 }, () => w.auth(body)));
    expect(new Set(answers.map((a) => a.result)).size).toBe(1);
    expect((await w.balances()).held).toBe(answers[0]!.result === 'APPROVED' ? 412n * USD : 0n);
  });

  test('two transactions racing for one unlock: one approval', async () => {
    const w = await world();
    const { token } = await w.cleared();
    const answers = await Promise.all([w.auth(w.payload(token)), w.auth(w.payload(token))]);
    expect(answers.filter((a) => a.result === 'APPROVED')).toHaveLength(1);
    expect(await w.holdRows()).toHaveLength(1);
  });

  test('a human-approved clearance over the threshold goes through', async () => {
    const w = await world({ mandate: { escalation: { amount_over: usd(100) } } });
    const without = await w.cleared();
    expect(await w.auth(w.payload(without.token))).toEqual(declined('ESCALATION_REQUIRED'));
    const human = await w.cleared(412, { approvalRef: 'clearance-approval' });
    expect(await w.auth(w.payload(human.token))).toEqual(approved);
  });

  test('a bad or stale signature is 401', async () => {
    const w = await world();
    const { token } = await w.cleared();
    expect((await w.send(w.payload(token), { secret: 'wrong' })).statusCode).toBe(401);
    expect((await w.send(w.payload(token), { at: new Date(Date.now() - 301_000) })).statusCode).toBe(401);
    expect(await w.holdRows()).toHaveLength(0);
  });

  test.each<[string, Payload]>([
    ['amount as a string', { amount_cents: '100' }],
    ['a negative amount', { amount_cents: -1 }],
    ['a fractional amount', { amount_cents: 1.5 }],
    ['an extra field', { pan: '4242424242424242' }],
    ['a card number in the descriptor', { merchant: { descriptor: 'ACME 4242 4242 4242 4242', mcc: '5734' } }],
    ['another currency', { currency: 'EUR' }],
  ])('declines %s and stores nothing', async (_name, overrides) => {
    const w = await world();
    const { token } = await w.cleared();
    const res = await w.send(w.payload(token, 41200, overrides));
    expect(res.json()).toEqual(declined('INVALID_REQUEST'));
    expect(await w.txRows()).toHaveLength(0);
    expect(await w.holdRows()).toHaveLength(0);
  });
});
