import { describe, expect, test } from 'vitest';
import { USD, world } from './helpers';

describe('reversals and refunds', () => {
  test('a partial reversal frees part and a full one frees the rest', async () => {
    const w = await world();
    const a = await w.authorized();
    expect((await w.send(w.reversal(a, a.txId, 30))).outcome).toBe('POSTED');
    expect(await w.balances()).toEqual({ held: 70n, owed: 0n });
    expect((await w.send(w.reversal(a, a.txId))).outcome).toBe('POSTED');
    expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
    await w.expectSpent(0n);
  });

  test('a redelivered partial reversal frees it once', async () => {
    const w = await world();
    const a = await w.authorized();
    const body = w.reversal(a, a.txId, 30);
    await Promise.all(Array.from({ length: 10 }, () => w.send(body)));
    await w.send(body);
    expect(await w.balances()).toEqual({ held: 70n, owed: 0n });
  });

  test('a reversal after capture is a NOOP', async () => {
    const w = await world();
    const a = await w.authorized();
    await w.send(w.capture(a, a.txId, 100));
    expect((await w.send(w.reversal(a, a.txId))).outcome).toBe('NOOP');
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
  });

  test('a refund posts below and above what is owed, and restores no budget', async () => {
    const w = await world();
    const a = await w.authorized();
    await w.send(w.capture(a, a.txId, 100));
    await w.send(w.refund(a, 40));
    expect(await w.balances()).toEqual({ held: 0n, owed: 60n });
    await w.send(w.refund(a, 100));
    expect(await w.balances()).toEqual({ held: 0n, owed: -40n });
    await w.expectSpent(100n);
  });

  test('an unknown card is UNMATCHED and posts nothing', async () => {
    const w = await world();
    const a = await w.authorized();
    const body = w.capture({ token: `tok_${'0'.repeat(64)}` }, a.txId, 100);
    expect(await w.send(body)).toEqual({ status: 200, outcome: 'UNMATCHED', flags: [] });
    expect(await w.send(body)).toEqual({ status: 200, outcome: 'UNMATCHED', flags: [] });
    expect(await w.balances()).toEqual({ held: 100n, owed: 0n });
  });

  test('a force-posted amount is visible to the daily budget', async () => {
    const w = await world();
    const c = await w.card();
    await w.send(w.capture(c, w.txId(), 100));
    expect((await w.ledger.getBalances(w.orgId)).receivable).toBe(100n * USD);
    await w.expectSpent(100n);
  });
});
