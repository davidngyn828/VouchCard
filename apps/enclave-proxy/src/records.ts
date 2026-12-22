import { authorizationRefusals, cardEvents, cardTransactions, holds, type Db } from '@vouchcard/db';
import { safeError } from '@vouchcard/unlock-store';
import { and, desc, eq } from 'drizzle-orm';

export type Result = { status: 'paid' | 'declined' | 'not_attempted' | 'unknown'; reasons?: string[] };

/** Approved, then given back without ever being captured. */
async function reversed(db: Db, tx: typeof cardTransactions.$inferSelect): Promise<boolean> {
  if (!tx.holdId) return false;
  const [hold] = await db.select().from(holds).where(eq(holds.id, tx.holdId));
  if (hold?.status !== 'CLOSED' || hold.capturedMicros !== 0n) return false;
  const [capture] = await db.select({ id: cardEvents.id }).from(cardEvents).where(and(
    eq(cardEvents.provider, tx.issuerProvider), eq(cardEvents.authorizationId, tx.issuerTxId), eq(cardEvents.type, 'capture'),
  )).limit(1);
  return !capture;
}

/** An outcome no later charge can change. */
export const isSettled = (result: Result): boolean => result.status === 'paid' || result.reasons?.[0] === 'REVERSED';

/** What VouchCard's own records say became of a clearance's charge. */
export async function recorded(db: Db, clearanceId: string): Promise<Result | undefined> {
  const transactions = await db.select().from(cardTransactions)
    .where(eq(cardTransactions.clearanceId, clearanceId)).orderBy(desc(cardTransactions.createdAt));
  const approved = transactions.find((t) => t.state === 'AUTHORIZED');
  if (approved) return (await reversed(db, approved)) ? { status: 'declined', reasons: ['REVERSED'] } : { status: 'paid' };
  // An authorization is still being decided.
  if (transactions.some((t) => t.state === 'PENDING')) return undefined;
  const [refusal] = await db.select().from(authorizationRefusals)
    .where(eq(authorizationRefusals.clearanceId, clearanceId)).orderBy(desc(authorizationRefusals.createdAt)).limit(1);
  const declined = refusal ?? transactions.find((t) => t.state === 'DECLINED');
  return declined ? { status: 'declined', reasons: declined.reasons } : undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A charge is recorded a moment after it is asked for. A refusal is only the outcome once `final` has made
 * sure that nothing more can be approved: until then the shop could still charge. `unknown` if neither
 * `paid` nor a final refusal turns up in time.
 */
export async function waitForOutcome(db: Db, clearanceId: string, waitMs: number, final: () => Promise<boolean>): Promise<Result> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const found = await recorded(db, clearanceId);
      if (found && isSettled(found)) return found;
      if (found && (await final())) {
        // Read again: an approval may have landed while the card was being closed off.
        const settled = await recorded(db, clearanceId);
        if (settled) return settled;
      }
    } catch (error) {
      console.error('reading the outcome failed:', safeError(error));
    }
    if (Date.now() >= until) return { status: 'unknown' };
    await sleep(100);
  }
}
