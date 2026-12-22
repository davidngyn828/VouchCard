import { randomUUID } from 'node:crypto';
import { cardEvents } from '@vouchcard/db';
import type { Ledger } from '@vouchcard/ledger-service';
import { simulatedIssuer } from '@vouchcard/rail-adapters';
import { recordEvent, replayEvents } from '@vouchcard/settlement-service';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { sweep } from '../src/sweep';
import { DAY, db, later, MINUTE, world } from './helpers';

type World = Awaited<ReturnType<typeof world>>;
const run = (w: World, ms: number, ledger: Ledger = w.ledger) => sweep({ db, ledger, now: later(ms) });
const down = async () => Promise.reject(new Error('stopped'));

/** An event the issuer sent, saved but never posted. */
async function unposted(w: World, charge: { token: string; txId: string }, body: object) {
  const event_id = `ev_${randomUUID()}`;
  const event = simulatedIssuer.parseEvent({ event_id, card_token: charge.token, authorization_id: charge.txId, ...body })!;
  const ledger = { ...w.ledger, captureHold: down, releaseHold: down };
  await expect(recordEvent({ db, ledger, adapter: simulatedIssuer }, event)).rejects.toThrow('stopped');
  const outcome = async () => (await db.select().from(cardEvents).where(eq(cardEvents.eventId, event_id)))[0]!.outcome;
  return { event, outcome };
}

const capture = (dollars: number, final = true) => ({ type: 'capture', amount_cents: dollars * 100, final });

describe('a card event saved but not posted', () => {
  test('a capture that was never posted is posted by the sweep, once', async () => {
    const w = await world();
    const charge = await w.charge('AUTHORIZED');
    const { event, outcome } = await unposted(w, charge, capture(100));
    expect(await w.balances()).toEqual({ held: 100n, owed: 0n });
    await run(w, 6 * MINUTE);
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
    expect(await outcome()).toBe('POSTED');
    await run(w, 6 * MINUTE);
    await recordEvent({ db, ledger: w.ledger, adapter: simulatedIssuer }, event);
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
  });

  test('a recent event is left to its redelivery', async () => {
    const w = await world();
    const { outcome } = await unposted(w, await w.charge('AUTHORIZED'), capture(100));
    await run(w, 1 * MINUTE);
    expect(await outcome()).toBeNull();
  });

  test('a capture and a reversal left unposted apply in the order received', async () => {
    const w = await world();
    const charge = await w.charge('AUTHORIZED');
    await unposted(w, charge, capture(30, false));
    await unposted(w, charge, { type: 'reversal' });
    await run(w, 6 * MINUTE);
    expect(await w.balances()).toEqual({ held: 0n, owed: 30n });
  });

  test('one event that cannot be posted does not stop the next', async () => {
    const w = await world();
    const bad = await w.charge('AUTHORIZED');
    const good = await w.charge('AUTHORIZED');
    const first = await unposted(w, bad, capture(100));
    const second = await unposted(w, good, capture(100));
    const result = await run(w, 6 * MINUTE, {
      ...w.ledger, captureHold: async (op) => (op.holdId === bad.holdId ? down() : w.ledger.captureHold(op)),
    });
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(await first.outcome()).toBeNull();
    expect(await second.outcome()).toBe('POSTED');
  });

  test('a capture unposted for eight days is posted against its hold, not after the hold has expired', async () => {
    const w = await world();
    const { outcome } = await unposted(w, await w.charge('AUTHORIZED'), capture(100));
    await run(w, 8 * DAY);
    expect(await outcome()).toBe('POSTED');
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
  });

  test('a run posts no more than its batch, and events that fail do not use it up', async () => {
    const w = await world();
    const [bad, one, two] = [await w.charge('AUTHORIZED'), await w.charge('AUTHORIZED'), await w.charge('AUTHORIZED')];
    await unposted(w, bad, capture(100));
    const first = await unposted(w, one, capture(100));
    const second = await unposted(w, two, capture(100));
    const ledger: Ledger = {
      ...w.ledger,
      // Events other tests left behind cannot be posted either.
      captureHold: async (op) => (op.orgId === w.orgId && op.holdId !== bad.holdId ? w.ledger.captureHold(op) : down()),
      releaseHold: down,
    };
    const replay = () => replayEvents({ db, ledger, adapter: simulatedIssuer }, later(6 * MINUTE)(), 1);
    expect((await replay()).posted).toBe(1);
    expect([await first.outcome(), await second.outcome()]).toEqual(['POSTED', null]);
    expect((await replay()).posted).toBe(1);
    expect(await second.outcome()).toBe('POSTED');
  });

  test('no hold expires while captures are still waiting for a later run', async () => {
    const w = await world();
    const [one, two] = [await w.charge('AUTHORIZED'), await w.charge('AUTHORIZED')];
    await unposted(w, one, capture(100));
    const second = await unposted(w, two, capture(100));
    const ledger: Ledger = {
      ...w.ledger,
      captureHold: async (op) => (op.orgId === w.orgId ? w.ledger.captureHold(op) : down()),
    };
    await sweep({ db, ledger, now: later(8 * DAY), batch: 1 });
    expect(await w.balances()).toEqual({ held: 100n, owed: 100n });
    await sweep({ db, ledger, now: later(8 * DAY), batch: 1 });
    expect(await second.outcome()).toBe('POSTED');
    expect(await w.balances()).toEqual({ held: 0n, owed: 200n });
  });
});
