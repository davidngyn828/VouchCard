import { cardTransactions, holds, type Db } from '@vouchcard/db';
import { HoldClosedError, type Ledger } from '@vouchcard/ledger-service';
import { safeError } from '@vouchcard/unlock-store';
import { and, eq, isNotNull, lt, sql } from 'drizzle-orm';

export const STALE_AUTHORIZATION_MS = 5 * 60_000;
export const HOLD_EXPIRY_MS = 7 * 24 * 60 * 60_000;

export type Deps = { db: Db; ledger: Ledger; now?: () => Date };
export type SweepResult = { declined: number; orphaned: number; expired: number; failed: number };

/** Clear up what nobody will finish. Safe to run twice, or beside settlement. */
export async function sweep(deps: Deps): Promise<SweepResult> {
  const { db, ledger } = deps;
  const now = (deps.now?.() ?? new Date()).getTime();
  const stale = new Date(now - STALE_AUTHORIZATION_MS);
  const result: SweepResult = { declined: 0, orphaned: 0, expired: 0, failed: 0 };

  const declined = await db.update(cardTransactions).set({ state: 'DECLINED', reasons: ['INTERRUPTED'] })
    .where(and(eq(cardTransactions.state, 'PENDING'), lt(cardTransactions.createdAt, stale)))
    .returning({ id: cardTransactions.id });
  result.declined = declined.length;

  const release = async (rows: { id: string; orgId: string }[], kind: 'orphan' | 'expire') => {
    let released = 0;
    for (const hold of rows) {
      try {
        await ledger.releaseHold({ orgId: hold.orgId, idempotencyKey: `${kind}:${hold.id}`, holdId: hold.id });
        released++;
      } catch (error) {
        if (error instanceof HoldClosedError) continue;
        result.failed++;
        console.error('sweep failed for hold', hold.id, safeError(error));
      }
    }
    return released;
  };

  const statesFor = (states: string) =>
    sql`exists (select 1 from card_transactions t where t.clearance_id = ${holds.clearanceId} and t.state in ${sql.raw(states)})`;
  const which = { id: holds.id, orgId: holds.orgId };

  // Placed for a charge that was then declined, and never captured from.
  result.orphaned = await release(
    await db.select(which).from(holds).where(and(
      eq(holds.status, 'OPEN'), isNotNull(holds.clearanceId), eq(holds.capturedMicros, 0n), lt(holds.createdAt, stale),
      statesFor("('DECLINED')"), sql`not ${statesFor("('PENDING','AUTHORIZED')")}`,
    )),
    'orphan',
  );

  result.expired = await release(
    await db.select(which).from(holds)
      .where(and(eq(holds.status, 'OPEN'), lt(holds.createdAt, new Date(now - HOLD_EXPIRY_MS)))),
    'expire',
  );
  return result;
}
