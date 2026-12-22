import { cardEvents } from '@vouchcard/db';
import { safeError } from '@vouchcard/unlock-store';
import { and, asc, eq, isNull, lt } from 'drizzle-orm';
import type { Deps } from './apply';
import { recordEvent } from './record';

/**
 * Post the events that were saved and never posted, as if the issuer had sent them again: it may not.
 * Oldest first, so that a capture and the reversal after it apply in that order.
 */
export async function replayEvents(deps: Omit<Deps, 'secret'>, before: Date): Promise<{ posted: number; failed: number }> {
  const rows = await deps.db.select({ eventId: cardEvents.eventId, payload: cardEvents.payload }).from(cardEvents)
    .where(and(eq(cardEvents.provider, deps.adapter.provider), isNull(cardEvents.outcome), lt(cardEvents.createdAt, before)))
    .orderBy(asc(cardEvents.createdAt));
  const result = { posted: 0, failed: 0 };
  for (const row of rows) {
    try {
      const event = deps.adapter.parseEvent(row.payload);
      if (!event) throw new Error('unreadable event');
      await recordEvent(deps, event);
      result.posted++;
    } catch (error) {
      result.failed++;
      console.error('event not posted', row.eventId, safeError(error));
    }
  }
  return result;
}
