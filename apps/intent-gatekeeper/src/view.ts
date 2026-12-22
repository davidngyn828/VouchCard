import { intentClearances, virtualCards } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import type { Deps } from './context';

export type ClearanceRow = typeof intentClearances.$inferSelect;

export type ClearanceView = {
  clearanceId: string;
  status: ClearanceRow['status'];
  reasons: string[];
  maxAmount: string;
  expiresAt?: string;
  cardToken?: string;
};

/** `withCard` only for the agent that asked: the token spends money. */
export async function view(deps: Deps, row: ClearanceRow, withCard: boolean): Promise<ClearanceView> {
  const result: ClearanceView = {
    clearanceId: row.id,
    status: row.status,
    reasons: row.reasons,
    maxAmount: row.maxMicros.toString(),
    ...(row.expiresAt ? { expiresAt: row.expiresAt.toISOString() } : {}),
  };
  if (withCard && row.status === 'APPROVED') {
    const [card] = await deps.db.select().from(virtualCards).where(eq(virtualCards.clearanceId, row.id));
    result.cardToken = card?.token;
  }
  return result;
}
