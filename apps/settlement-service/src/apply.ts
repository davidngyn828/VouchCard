import { virtualCards, type Db } from '@vouchcard/db';
import { HoldClosedError, type Ledger, type OpResult } from '@vouchcard/ledger-service';
import type { IssuerAdapter, SettlementEvent } from '@vouchcard/rail-adapters';
import { and, eq } from 'drizzle-orm';
import { closeAuthorization } from './close';

export type Deps = { db: Db; ledger: Ledger; adapter: IssuerAdapter; secret: string; now?: () => Date };
export type Applied = { outcome: 'POSTED' | 'NOOP' | 'UNMATCHED'; flags: string[]; orgId?: string; ledgerTxId?: string };
export type Card = typeof virtualCards.$inferSelect;

const posted = (orgId: string, result: OpResult): Applied => ({
  outcome: 'POSTED', flags: result.flags, orgId, ledgerTxId: result.transactionId,
});

/** Post one event. Every ledger write is keyed by the event, so running it again posts nothing new. */
export async function applyEvent(deps: Omit<Deps, 'secret'>, event: SettlementEvent): Promise<Applied> {
  const provider = deps.adapter.provider;
  const [card] = await deps.db.select().from(virtualCards)
    .where(and(eq(virtualCards.token, event.cardToken), eq(virtualCards.issuerProvider, provider)));
  if (!card) return { outcome: 'UNMATCHED', flags: [] };

  const key = `event:${provider}:${event.eventId}`;
  const done = await deps.ledger.findOperation({ orgId: card.orgId, idempotencyKey: key });
  if (done) return posted(card.orgId, done);

  const post = (result: OpResult) => posted(card.orgId, result);
  const amount = event.amountMicros;
  if (event.type === 'refund') {
    return post(await deps.ledger.refund({ orgId: card.orgId, idempotencyKey: key, amount: amount!, refundRef: key }));
  }

  const authorization = await closeAuthorization(deps.db, card, provider, event.authorizationId!);
  // The hold to act on: the approved one, or one the webhook placed before it was interrupted.
  const holdId =
    authorization === 'OTHER_CARD' ? undefined
    : authorization.state === 'AUTHORIZED' ? authorization.holdId!
    : (await deps.ledger.findOperation({
        orgId: card.orgId, idempotencyKey: `auth:${provider}:${authorization.issuerTxId}`,
      }))?.holdId;

  if (event.type === 'capture') {
    if (holdId) {
      return post(await deps.ledger.captureHold({
        orgId: card.orgId, idempotencyKey: key, holdId, amount: amount!, settlementRef: key, final: event.final,
      }));
    }
    // No approval to draw on, but the money has moved.
    return post(await deps.ledger.forcePost({
      orgId: card.orgId, idempotencyKey: key, amount: amount!, settlementRef: key,
      cardRef: card.id, mandateId: card.mandateId,
    }));
  }

  const nothing: Applied = { outcome: 'NOOP', flags: [], orgId: card.orgId };
  if (!holdId || authorization === 'OTHER_CARD') return nothing;
  try {
    // A partial reversal only means something against an approval that stands.
    return post(await deps.ledger.releaseHold({
      orgId: card.orgId, idempotencyKey: key, holdId,
      amount: authorization.state === 'AUTHORIZED' ? amount : undefined,
    }));
  } catch (error) {
    if (error instanceof HoldClosedError) return nothing;
    throw error;
  }
}
