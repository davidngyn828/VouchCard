import { replayRepayments } from '@vouchcard/billing-service';
import { cardTransactions, holds, intentClearances, virtualCards, type Db } from '@vouchcard/db';
import { HoldClosedError, type Ledger } from '@vouchcard/ledger-service';
import { simulatedIssuer } from '@vouchcard/rail-adapters';
import { replayEvents } from '@vouchcard/settlement-service';
import { safeError } from '@vouchcard/unlock-store';
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';

export const STALE_AUTHORIZATION_MS = 5 * 60_000;
export const HOLD_EXPIRY_MS = 7 * 24 * 60 * 60_000;

/** `batch` is the most saved events, and the most repayments, that one run posts. */
export type Deps = { db: Db; ledger: Ledger; now?: () => Date; batch?: number };
export type SweepResult = { interrupted: number; events: number; repayments: number; declined: number; orphaned: number; expired: number; failed: number };

/** Clear up what nobody will finish. Safe to run twice, or beside settlement. */
export async function sweep(deps: Deps): Promise<SweepResult> {
  const { db, ledger, batch = 500 } = deps;
  const now = (deps.now?.() ?? new Date()).getTime();
  const stale = new Date(now - STALE_AUTHORIZATION_MS);
  const result: SweepResult = { interrupted: 0, events: 0, repayments: 0, declined: 0, orphaned: 0, expired: 0, failed: 0 };

  // Money that has moved is posted before any hold it draws on can be released below.
  // The only issuer there is so far is the simulated one.
  const events = await replayEvents({ db, ledger, adapter: simulatedIssuer, now: deps.now }, stale, batch);
  result.events = events.posted;
  result.failed += events.failed;

  const repayments = await replayRepayments({ db, ledger }, stale, batch);
  result.repayments = repayments.posted;
  result.failed += repayments.failed;

  // A request nobody will finish. An approved one is timed from the end of the window it was approved in.
  // Together or not at all: a denied clearance must never keep a usable card.
  result.interrupted = await db.transaction(async (tx) => {
    const rows = await tx.update(intentClearances).set({ status: 'DENIED', reasons: ['INTERRUPTED'] })
      .where(and(eq(intentClearances.status, 'PROCESSING'), or(
        and(isNull(intentClearances.decisionSignature), lt(intentClearances.createdAt, stale)),
        and(isNotNull(intentClearances.decisionSignature), lt(intentClearances.expiresAt, stale)),
      )))
      .returning({ id: intentClearances.id });
    if (rows.length > 0) {
      await tx.update(virtualCards).set({ status: 'USED' })
        .where(inArray(virtualCards.clearanceId, rows.map((row) => row.id)));
    }
    return rows.length;
  });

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

  // A micro-payment's hold belongs to its payment: it was reserved under the key `x402:{payment id}`.
  const paymentIn = (states: string) => sql`exists (
    select 1 from ledger_transactions l join payments p on l.idempotency_key = 'x402:' || p.id::text and p.org_id = l.org_id
    where l.hold_id = ${holds.id} and p.state in ${sql.raw(states)})`;

  // Left behind by a payment that was given up.
  result.orphaned += await release(
    await db.select(which).from(holds).where(and(eq(holds.status, 'OPEN'), paymentIn("('FREED','REFUSED')"))),
    'orphan',
  );

  // A full batch of events may have left more behind, and one of those may be a capture drawing on a hold
  // that is due. Expiring waits for a run that reaches the end of them.
  if (events.posted >= batch) return result;

  result.expired = await release(
    await db.select(which).from(holds).where(and(
      eq(holds.status, 'OPEN'), lt(holds.createdAt, new Date(now - HOLD_EXPIRY_MS)),
      // However old, a payment that may still be collected keeps its money.
      sql`not ${paymentIn("('RECEIVED','SIGNED')")}`,
    )),
    'expire',
  );
  return result;
}
