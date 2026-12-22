import { describe, expect, test } from 'vitest';
import { sweep } from '../src/sweep';
import { DAY, db, later, MINUTE, USD, world } from './helpers';

const run = (w: Awaited<ReturnType<typeof world>>, ms: number) => sweep({ db, ledger: w.ledger, now: later(ms) });

describe('sweep', () => {
  test('expires only holds older than seven days', async () => {
    const w = await world();
    const id = await w.hold();
    await run(w, 6 * DAY);
    expect(await w.holdStatus(id)).toBe('OPEN');
    await run(w, 8 * DAY);
    expect(await w.holdStatus(id)).toBe('CLOSED');
    expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
  });

  test('releases only the remainder of a partly captured hold', async () => {
    const w = await world();
    const id = await w.hold();
    await w.ledger.captureHold({ orgId: w.orgId, idempotencyKey: 'c', holdId: id, amount: 30n * USD, settlementRef: 'c', final: false });
    await run(w, 8 * DAY);
    expect(await w.balances()).toEqual({ held: 0n, owed: 30n });
  });

  test('declines a stale PENDING authorization and frees its hold', async () => {
    const w = await world();
    const a = await w.charge('PENDING');
    await run(w, 1 * MINUTE);
    expect((await w.txState(a.txId)).state).toBe('PENDING');
    await run(w, 6 * MINUTE);
    expect(await w.txState(a.txId)).toMatchObject({ state: 'DECLINED', reasons: ['INTERRUPTED'] });
    expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
  });

  test('frees a hold left on a declined authorization, but not an approved one', async () => {
    const w = await world();
    const orphan = await w.charge('DECLINED');
    const approved = await w.charge('AUTHORIZED');
    await run(w, 6 * MINUTE);
    expect(await w.holdStatus(orphan.holdId)).toBe('CLOSED');
    expect(await w.holdStatus(approved.holdId)).toBe('OPEN');
    expect(await w.balances()).toEqual({ held: 100n, owed: 0n });
  });

  test('running twice releases once', async () => {
    const w = await world();
    await w.hold();
    await Promise.all([run(w, 8 * DAY), run(w, 8 * DAY)]);
    await run(w, 8 * DAY);
    expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
  });

  test('a capture racing the sweep posts once', async () => {
    const w = await world();
    const id = await w.hold();
    await Promise.all([
      run(w, 8 * DAY),
      w.ledger.captureHold({ orgId: w.orgId, idempotencyKey: 'c', holdId: id, amount: 100n * USD, settlementRef: 'c' }),
    ]);
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
  });

  test('one failing hold does not stop the rest', async () => {
    const w = await world();
    const bad = await w.hold();
    const good = await w.hold();
    const result = await sweep({
      db, now: later(8 * DAY),
      ledger: { ...w.ledger, releaseHold: async (op) => (op.holdId === bad ? Promise.reject(new Error('x')) : w.ledger.releaseHold(op)) },
    });
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(await w.holdStatus(good)).toBe('CLOSED');
    expect(await w.holdStatus(bad)).toBe('OPEN');
  });
});
