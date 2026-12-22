import { randomBytes } from 'node:crypto';
import { intentClearances, virtualCards } from '@vouchcard/db';
import { and, eq } from 'drizzle-orm';
import { clock, type Deps } from './context';
import type { ClearRequest } from './schema';
import type { ClearanceRow } from './view';
import { normalizeMerchant, safeError } from '@vouchcard/unlock-store';

const UNLOCK_TTL_SECONDS = 300;

/**
 * Writes only a row still being processed. A request can finish after the sweep has given up on it, or
 * after its own approval was saved: then the row as it stands is the answer, and unless that answer is
 * APPROVED any card made for it is closed.
 */
export async function setStatus(deps: Deps, id: string, values: Partial<typeof intentClearances.$inferInsert>): Promise<ClearanceRow> {
  const [written] = await deps.db.update(intentClearances).set(values)
    .where(and(eq(intentClearances.id, id), eq(intentClearances.status, 'PROCESSING'))).returning();
  if (written) return written;
  const [current] = await deps.db.select().from(intentClearances).where(eq(intentClearances.id, id));
  if (current!.status !== 'APPROVED') {
    await deps.db.update(virtualCards).set({ status: 'USED' }).where(eq(virtualCards.clearanceId, id));
  }
  return current!;
}

/** Mint the single-use card and its unlock. The clearance becomes APPROVED only once both exist. */
export async function issue(deps: Deps, row: ClearanceRow, agentDid: string, approvalRef?: string): Promise<ClearanceRow> {
  if (row.status !== 'PROCESSING') return row;
  const token = `tok_${randomBytes(32).toString('hex')}`;
  const [card] = await deps.db.insert(virtualCards).values({
    orgId: row.orgId, clearanceId: row.id, mandateId: row.mandateId, issuerProvider: 'simulated',
    token, cardType: 'SINGLE_USE', status: 'ACTIVE',
  }).returning();
  try {
    await deps.store.put({
      cardId: card!.id, cardToken: token, clearanceId: row.id, orgId: row.orgId, mandateId: row.mandateId, agentDid,
      maxMicros: row.maxMicros.toString(), currency: 'USD',
      merchant: normalizeMerchant((row.request as ClearRequest).merchant.name),
      firstTimeMerchant: row.firstTimeMerchant, approvalRef,
    }, UNLOCK_TTL_SECONDS);
  } catch (error) {
    console.error('unlock store unavailable:', safeError(error));
    return setStatus(deps, row.id, { status: 'DENIED', reasons: ['UNLOCK_UNAVAILABLE'] });
  }
  return setStatus(deps, row.id, {
    status: 'APPROVED',
    expiresAt: new Date(clock(deps).getTime() + UNLOCK_TTL_SECONDS * 1000),
  });
}
