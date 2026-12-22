import { describe, expect, test } from 'vitest';
import { at, USD, world } from './helpers';

async function billed(amount = 100n * USD) {
  const w = await world();
  await w.charge('2025-01-05', amount);
  await w.issue('2025-02-01');
  return w;
}

describe('statement status', () => {
  test('due, partly paid, paid with its time', async () => {
    const w = await billed();
    expect(await w.status('2025-01', '2025-02-10')).toEqual({ status: 'DUE', paidAt: null });
    await w.repay('2025-02-05', 60n * USD);
    expect(await w.status('2025-01', '2025-02-10')).toEqual({ status: 'DUE', paidAt: null });
    await w.repay('2025-02-07', 40n * USD);
    await w.repay('2025-02-09', 1n * USD);
    expect(await w.status('2025-01', '2025-02-10')).toEqual({ status: 'PAID', paidAt: at('2025-02-07') });
  });

  test('overdue after the end of the due day, then paid late', async () => {
    const w = await billed();
    expect((await w.status('2025-01', '2025-02-15T23:59:59.999Z')).status).toBe('DUE');
    expect((await w.status('2025-01', '2025-02-16T00:00:00.000Z')).status).toBe('OVERDUE');
    await w.repay('2025-02-20', 100n * USD);
    expect(await w.status('2025-01', '2025-02-21')).toEqual({ status: 'PAID', paidAt: at('2025-02-20') });
  });

  test('a repayment between month end and issue counts', async () => {
    const w = await world();
    await w.charge('2025-01-05', 100n * USD);
    await w.repay('2025-02-01T01:00:00Z', 100n * USD);
    await w.issue('2025-02-03');
    expect((await w.status('2025-01', '2025-02-04')).status).toBe('PAID');
  });

  test('a refund counts toward payment', async () => {
    const w = await billed();
    await w.refund('2025-02-03', 100n * USD);
    expect((await w.status('2025-01', '2025-02-04')).status).toBe('PAID');
  });

  test('one repayment settles an unpaid amount on both statements that show it', async () => {
    const w = await billed();
    await w.charge('2025-02-05', 50n * USD);
    await w.issue('2025-03-01');
    await w.repay('2025-03-02', 150n * USD);
    expect((await w.status('2025-01', '2025-03-03')).status).toBe('PAID');
    expect((await w.status('2025-02', '2025-03-03')).status).toBe('PAID');
  });

  test('reading does not search old history: a payment dated long before the last bill counts from the next one', async () => {
    const w = await billed();
    // Only a badly wrong clock could record this: two days before the end of a month already billed.
    await w.repay('2025-01-30', 100n * USD);
    expect((await w.status('2025-01', '2025-02-10')).status).toBe('DUE');
    await w.issue('2025-03-01');
    expect(await w.status('2025-01', '2025-03-02')).toEqual({ status: 'PAID', paidAt: at('2025-01-30') });
  });

  test('a repayment already on a statement does not pay it again', async () => {
    const w = await world();
    await w.charge('2025-01-05', 100n * USD);
    await w.repay('2025-01-20', 40n * USD);
    await w.issue('2025-02-01');
    await w.repay('2025-02-02', 40n * USD);
    expect((await w.status('2025-01', '2025-02-03')).status).toBe('DUE');
  });
});
