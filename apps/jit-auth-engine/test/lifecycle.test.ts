import { cardTransactions, virtualCards } from '@vouchcard/db';
import { hashRequest } from '@vouchcard/mandate-dsl';
import { simulatedIssuer } from '@vouchcard/rail-adapters';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { db, store, USD, world } from './helpers';

test('a card that is not active is declined with no hold', async () => {
  const w = await world();
  const { token } = await w.cleared();
  await db.update(virtualCards).set({ status: 'USED' }).where(eq(virtualCards.token, token));
  expect(await w.auth(w.payload(token))).toEqual({ result: 'DECLINED', reasons: ['CARD_CLOSED'] });
  expect(await w.holdRows()).toHaveLength(0);
});

test('a retry still answers when settlement has already closed the hold', async () => {
  const w = await world();
  const { token, clearanceId } = await w.cleared();
  const body = w.payload(token);
  const parsed = simulatedIssuer.parseAuthorization(body)!;
  const hold = await w.ledger.reserveHold({
    orgId: w.orgId, idempotencyKey: `auth:simulated:${parsed.transactionId}`, mandateId: w.mandateId,
    agentDid: w.did, amount: 412n * USD, currency: 'USD', mcc: '5734', clearanceId,
  });
  await db.insert(cardTransactions).values({
    orgId: w.orgId, cardId: (await store.get(token))!.cardId, clearanceId, issuerProvider: 'simulated',
    issuerTxId: parsed.transactionId, state: 'PENDING', fingerprint: hashRequest(parsed.raw), mcc: '5734',
    merchantDescriptor: 'ACME', amountMicros: 412n * USD, payload: parsed.raw,
  });
  await w.ledger.releaseHold({ orgId: w.orgId, idempotencyKey: 'settlement', holdId: hold.holdId! });
  expect(await w.auth(body)).toEqual({ result: 'DECLINED', reasons: ['INTERRUPTED'] });
});
