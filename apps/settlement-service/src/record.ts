import { cardEvents } from '@vouchcard/db';
import { hashRequest } from '@vouchcard/mandate-dsl';
import type { SettlementEvent } from '@vouchcard/rail-adapters';
import { and, eq, isNull } from 'drizzle-orm';
import { applyEvent, type Applied, type Deps } from './apply';
import { EventConflictError } from './errors';

type Answer = Pick<Applied, 'outcome' | 'flags'>;

/**
 * The event is written down before anything is posted, so one event ID can only ever carry one
 * content. A row with no outcome was interrupted and is applied again.
 */
export async function recordEvent(deps: Omit<Deps, 'secret'>, event: SettlementEvent): Promise<Answer> {
  const provider = deps.adapter.provider;
  const fingerprint = hashRequest(event.raw);
  await deps.db.insert(cardEvents).values({
    provider, eventId: event.eventId, type: event.type, fingerprint,
    authorizationId: event.authorizationId, amountMicros: event.amountMicros, payload: event.raw,
  }).onConflictDoNothing();

  const thisEvent = and(eq(cardEvents.provider, provider), eq(cardEvents.eventId, event.eventId));
  const read = async () => (await deps.db.select().from(cardEvents).where(thisEvent))[0]!;
  const row = await read();
  if (row.fingerprint !== fingerprint) throw new EventConflictError('event id reused with different content');
  if (row.outcome) return { outcome: row.outcome, flags: row.flags };

  const { outcome, flags, orgId, ledgerTxId } = await applyEvent(deps, event);
  await deps.db.update(cardEvents).set({ outcome, flags, orgId, ledgerTxId })
    .where(and(thisEvent, isNull(cardEvents.outcome)));
  const stored = await read();
  return { outcome: stored.outcome!, flags: stored.flags };
}
