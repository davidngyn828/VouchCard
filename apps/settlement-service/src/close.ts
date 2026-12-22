import { cardTransactions, virtualCards, type Db } from '@vouchcard/db';
import { and, eq } from 'drizzle-orm';
import type { Card } from './apply';

export type Authorization = typeof cardTransactions.$inferSelect;

/**
 * Make sure this authorization can no longer place or keep a hold, unless it was already approved.
 * The unique transaction ID settles the race with the card webhook: its insert or its move to
 * AUTHORIZED fails once ours has happened.
 */
export async function closeAuthorization(
  db: Db, card: Card, provider: string, authorizationId: string,
): Promise<Authorization | 'OTHER_CARD'> {
  const thisTx = and(eq(cardTransactions.issuerProvider, provider), eq(cardTransactions.issuerTxId, authorizationId));
  const read = async () => (await db.select().from(cardTransactions).where(thisTx))[0];

  let row = await read();
  if (row && row.cardId !== card.id) return 'OTHER_CARD';
  if (row?.state === 'AUTHORIZED') return row;

  // The clearance is spent: no other transaction may use this card now.
  await db.update(virtualCards).set({ status: 'USED' }).where(eq(virtualCards.id, card.id));
  // Including a charge the webhook is approving on this card under another transaction ID.
  await db.update(cardTransactions).set({ state: 'DECLINED', reasons: ['CLOSED_BY_SETTLEMENT'] })
    .where(and(eq(cardTransactions.cardId, card.id), eq(cardTransactions.state, 'PENDING')));
  if (!row) {
    await db.insert(cardTransactions).values({
      orgId: card.orgId, cardId: card.id, clearanceId: card.clearanceId, issuerProvider: provider,
      issuerTxId: authorizationId, state: 'DECLINED', fingerprint: 'closed', mcc: '0000', merchantDescriptor: '',
      amountMicros: 0n, reasons: ['CLOSED_BY_SETTLEMENT'], payload: {},
    }).onConflictDoNothing();
  }
  row = await read();
  return row!.cardId === card.id ? row! : 'OTHER_CARD';
}
