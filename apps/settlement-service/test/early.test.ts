import { authorizationRefusals, cardTransactions } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import { hashRequest } from '@vouchcard/mandate-dsl';
import { simulatedIssuer } from '@vouchcard/rail-adapters';
import { describe, expect, test } from 'vitest';
import { db, USD, world } from './helpers';

type World = Awaited<ReturnType<typeof world>>;

/** What the card webhook leaves if it stops between writing the row and finishing. */
async function pending(w: World, withHold: boolean) {
  const c = await w.card();
  const txId = w.txId();
  const parsed = simulatedIssuer.parseAuthorization(w.authRequest(c.token, txId))!;
  if (withHold) {
    await w.ledger.reserveHold({
      orgId: w.orgId, idempotencyKey: `auth:simulated:${txId}`, mandateId: w.mandateId, agentDid: w.did,
      amount: 100n * USD, currency: 'USD', mcc: '5734', clearanceId: c.clearanceId,
    });
  }
  await db.insert(cardTransactions).values({
    orgId: w.orgId, cardId: c.id, clearanceId: c.clearanceId, issuerProvider: 'simulated', issuerTxId: txId,
    state: 'PENDING', fingerprint: hashRequest(parsed.raw), mcc: '5734', merchantDescriptor: 'ACME',
    amountMicros: 100n * USD, payload: parsed.raw,
  });
  return { ...c, txId };
}

describe('messages that beat their authorization', () => {
  test.each([true, false])('a capture while PENDING (hold: %s) posts once and declines the row', async (withHold) => {
    const w = await world();
    const a = await pending(w, withHold);
    expect((await w.send(w.capture(a, a.txId, 100))).outcome).toBe('POSTED');
    expect(await w.txRow(a.txId)).toMatchObject({ state: 'DECLINED' });
    expect((await w.charge(a.token, a.txId)).result).toBe('DECLINED');
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
    await w.expectSpent(100n);
  });

  test('a capture before the authorization is force-posted and the authorization is declined', async () => {
    const w = await world();
    const c = await w.card();
    const txId = w.txId();
    expect(await w.send(w.capture(c, txId, 100))).toEqual({ status: 200, outcome: 'POSTED', flags: ['FORCE_POST'] });
    expect(await w.charge(c.token, txId)).toEqual({ result: 'DECLINED', reasons: ['CLOSED_BY_SETTLEMENT'] });
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
    await w.expectSpent(100n);
  });

  test('a capture racing its authorization counts once', async () => {
    const w = await world();
    for (let i = 0; i < 8; i++) {
      const c = await w.card();
      const txId = w.txId();
      const body = w.capture(c, txId, 100);
      const [, first] = await Promise.all([w.charge(c.token, txId), w.send(body)]);
      if (first.status !== 200) expect((await w.send(body)).status).toBe(200);
    }
    expect(await w.balances()).toEqual({ held: 0n, owed: 800n });
    await w.expectSpent(800n);
  });

  test('a reversal before the authorization declines it', async () => {
    const w = await world();
    const c = await w.card();
    const txId = w.txId();
    expect((await w.send(w.reversal(c, txId))).outcome).toBe('NOOP');
    expect((await w.charge(c.token, txId)).result).toBe('DECLINED');
    expect(await w.holdRows()).toHaveLength(0);
  });

  test('a reversal while PENDING frees the whole hold, whatever its amount', async () => {
    const w = await world();
    const a = await pending(w, true);
    expect((await w.send(w.reversal(a, a.txId, 10))).outcome).toBe('POSTED');
    expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
  });

  test.each(['capture', 'reversal'])('after an early %s a new transaction id is declined', async (kind) => {
    const w = await world();
    const c = await w.card();
    await w.send(kind === 'capture' ? w.capture(c, w.txId(), 100) : w.reversal(c, w.txId()));
    expect(await w.charge(c.token, w.txId())).toEqual({ result: 'DECLINED', reasons: ['CARD_CLOSED'] });
  });

  test.each(['capture', 'reversal'])("a %s naming another card's authorization leaves it alone", async (kind) => {
    const w = await world();
    const victim = await w.authorized();
    const other = await w.card();
    await w.send(kind === 'capture' ? w.capture(other, victim.txId, 25) : w.reversal(other, victim.txId));
    expect(await w.txRow(victim.txId)).toMatchObject({ state: 'AUTHORIZED' });
    expect(await w.balances()).toEqual({ held: 100n, owed: kind === 'capture' ? 25n : 0n });
  });

  test('a capture on a declined authorization is force-posted', async () => {
    const w = await world();
    const c = await w.card();
    const txId = w.txId();
    expect((await w.charge(c.token, txId, 500)).result).toBe('DECLINED');
    await db.insert(cardTransactions).values({
      orgId: w.orgId, cardId: c.id, clearanceId: c.clearanceId, issuerProvider: 'simulated', issuerTxId: txId,
      state: 'DECLINED', fingerprint: 'x', mcc: '5734', merchantDescriptor: 'ACME', amountMicros: 500n * USD, payload: {},
    });
    expect((await w.send(w.capture(c, txId, 50))).flags).toEqual(['FORCE_POST']);
    expect(await w.balances()).toEqual({ held: 0n, owed: 50n });
  });
});

describe('after a refused authorization', () => {
  test('a capture settles as it would with no record of the refusal', async () => {
    const w = await world();
    const settle = async (refused: boolean) => {
      const c = await w.card();
      const txId = w.txId();
      // $500 is over the card's $412, so it is refused before any transaction row exists.
      if (refused) expect((await w.charge(c.token, txId, 500)).reasons).toEqual(['OVER_MAXIMUM']);
      if (refused) {
        await expect.poll(async () =>
          (await db.select().from(authorizationRefusals).where(eq(authorizationRefusals.issuerTxId, txId))).length).toBe(1);
      }
      const { status, outcome, flags } = await w.send(w.capture(c, txId, 100));
      return { status, outcome, flags, row: (await w.txRow(txId))?.reasons };
    };
    expect(await settle(true)).toEqual(await settle(false));
  });
});
