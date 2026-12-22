import { randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { USD, world } from './helpers';

describe('POST /webhooks/bank/repayments', () => {
  test('a repayment posts once however often it is delivered', async () => {
    const w = await world();
    await w.charge('2025-01-05', 100n * USD);
    const body = w.payment(6000);
    const first = await w.deliver(body);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ status: 'POSTED' });
    const rest = await Promise.all(Array.from({ length: 10 }, () => w.deliver(body)));
    expect(rest.every((r) => r.statusCode === 200)).toBe(true);
    expect(await w.owed()).toBe(40n * USD);
  });

  test('more than is owed leaves a credit balance', async () => {
    const w = await world();
    expect((await w.deliver(w.payment(500))).statusCode).toBe(200);
    expect(await w.owed()).toBe(-5n * USD);
  });

  test.each<[string, number, (w: Awaited<ReturnType<typeof world>>) => [unknown, object?]]>([
    ['a bad signature', 401, (w) => [w.payment(100), { secret: 'guess' }]],
    ['a stale timestamp', 401, (w) => [w.payment(100), { timestamp: '2020-01-01T00:00:00Z' }]],
    ['not JSON', 400, () => ['{']],
    ['a zero amount', 400, (w) => [w.payment(0)]],
    ['a fraction of a cent', 400, (w) => [w.payment(1.5)]],
    ['an amount as text', 400, (w) => [w.payment(100, { amount_cents: '100' })]],
    ['an unknown field', 400, (w) => [w.payment(100, { memo: 'x' })]],
    ['a card number as reference', 400, (w) => [w.payment(100, { payment_ref: '4111111111111111' })]],
    ['an unknown organization', 404, (w) => [w.payment(100, { org_id: randomUUID() })]],
  ])('%s posts nothing', async (_name, status, make) => {
    const w = await world();
    const [body, options] = make(w);
    expect((await w.deliver(body, options)).statusCode).toBe(status);
    expect(await w.owed()).toBe(0n);
  });

  test('the same reference with another amount or organization is 409', async () => {
    const w = await world();
    const other = await world();
    const body = w.payment(100);
    await w.deliver(body);
    expect((await w.deliver({ ...body, amount_cents: 200 })).statusCode).toBe(409);
    expect((await other.deliver({ ...body, org_id: other.orgId })).statusCode).toBe(409);
    expect(await w.owed()).toBe(-1n * USD);
    expect(await other.owed()).toBe(0n);
  });

  test('a failure after the claim is retried to success, and nothing secret is logged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail = true;
    const w = await world((ledger) => ({
      repayBalance: async (op) => {
        if (fail) {
          fail = false;
          throw new Error(`down bank-secret ${op.paymentRef}`);
        }
        return ledger.repayBalance(op);
      },
    }));
    const body = w.payment(100);
    expect((await w.deliver(body)).statusCode).toBe(503);
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('bank-secret');
    expect((await w.deliver(body)).statusCode).toBe(200);
    expect(await w.owed()).toBe(-1n * USD);
    log.mockRestore();
  });
});
