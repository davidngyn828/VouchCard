import { randomUUID } from 'node:crypto';
import { receiveRepayment, replayRepayments } from '@vouchcard/billing-service';
import { bankPayments } from '@vouchcard/db';
import type { Ledger } from '@vouchcard/ledger-service';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { sweep } from '../src/sweep';
import { db, later, MINUTE, USD, world } from './helpers';

type World = Awaited<ReturnType<typeof world>>;
const run = (w: World, ms: number, ledger: Ledger = w.ledger) => sweep({ db, ledger, now: later(ms) });
const down = async () => Promise.reject(new Error('stopped'));

/** 100 dollars owed, and a repayment of it that the bank sent and we claimed but never posted. */
async function unposted() {
  const w = await world();
  await w.ledger.captureHold({ orgId: w.orgId, idempotencyKey: 'c', holdId: await w.hold(), amount: 100n * USD, settlementRef: 'c' });
  const bank = { payment_ref: randomUUID(), org_id: w.orgId, amount_cents: 10_000 };
  await expect(receiveRepayment({ db, ledger: { ...w.ledger, repayBalance: down } }, bank)).rejects.toThrow('stopped');
  return { w, bank };
}

describe('a repayment claimed but not posted', () => {
  test('a claimed repayment is posted by the sweep, once', async () => {
    const { w, bank } = await unposted();
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
    await run(w, 6 * MINUTE);
    expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
    await run(w, 6 * MINUTE);
    await receiveRepayment({ db, ledger: w.ledger }, bank);
    expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
  });

  test('a recent one is left alone', async () => {
    const { w } = await unposted();
    await run(w, 1 * MINUTE);
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
  });

  test('one that cannot be posted does not stop the next', async () => {
    const bad = await unposted();
    const good = await unposted();
    const ledger: Ledger = {
      ...good.w.ledger,
      repayBalance: async (op) => (op.orgId === bad.w.orgId ? down() : good.w.ledger.repayBalance(op)),
    };
    expect((await run(good.w, 6 * MINUTE, ledger)).failed).toBeGreaterThanOrEqual(1);
    expect(await good.w.balances()).toEqual({ held: 0n, owed: 0n });
    expect(await bad.w.balances()).toEqual({ held: 0n, owed: 100n });
  });

  test('a repayment is marked once posted, and is not read again', async () => {
    const { w, bank } = await unposted();
    const postedAt = async () =>
      (await db.select().from(bankPayments).where(eq(bankPayments.paymentRef, bank.payment_ref)))[0]!.postedAt;
    expect(await postedAt()).toBeNull();
    await run(w, 6 * MINUTE);
    expect(await postedAt()).toBeInstanceOf(Date);

    const direct = { ...bank, payment_ref: randomUUID(), amount_cents: 1 };
    await receiveRepayment({ db, ledger: w.ledger }, direct).catch(() => {});
    const [row] = await db.select().from(bankPayments).where(eq(bankPayments.paymentRef, direct.payment_ref));
    expect(row!.postedAt).toBeInstanceOf(Date);
  });

  test('a run posts no more than its batch, and repayments that fail do not use it up', async () => {
    const bad = await unposted();
    const first = await unposted();
    const second = await unposted();
    const mine = [first.w.orgId, second.w.orgId];
    const ledger: Ledger = {
      ...first.w.ledger,
      repayBalance: async (op) => (mine.includes(op.orgId) ? first.w.ledger.repayBalance(op) : down()),
    };
    const replay = () => replayRepayments({ db, ledger }, later(6 * MINUTE)(), 1);
    expect((await replay()).posted).toBe(1);
    expect(await first.w.balances()).toEqual({ held: 0n, owed: 0n });
    expect(await second.w.balances()).toEqual({ held: 0n, owed: 100n });
    expect((await replay()).posted).toBe(1);
    expect(await second.w.balances()).toEqual({ held: 0n, owed: 0n });
    expect(await bad.w.balances()).toEqual({ held: 0n, owed: 100n });
  });
});
