import { creditBalances, ledgerTransactions, statementLines, statements, type Db } from '@vouchcard/db';
import { safeError } from '@vouchcard/unlock-store';
import { and, desc, eq, sql } from './db';
import { describe } from './describe';
import { movements, unbilled, unbilledSince } from './entries';

const DAY = 24 * 60 * 60_000;
const CENT = 10_000n;

const monthOf = (date: Date) => date.toISOString().slice(0, 7);
/** The first instant after `month`, which is also the start of the next one. */
function periodEnd(month: string): Date {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year!, number!, 1));
}

/** The end of the 15th after the month, or of the day 14 days after a late issue. */
function dueDate(end: Date, issuedAt: Date): Date {
  const fifteenth = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 15);
  const day = new Date(Math.max(fifteenth, issuedAt.getTime() + 14 * DAY));
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 23, 59, 59, 999));
}

const latest = async (db: Pick<Db, 'select'>, orgId: string) =>
  (await db.select().from(statements).where(eq(statements.orgId, orgId)).orderBy(desc(statements.month)).limit(1))[0];

/**
 * Wait out every ledger write already under way: each holds the credit line while it reads the clock and
 * commits, so afterwards nothing dated earlier is still to appear. The lock is let go at once, because
 * card authorizations need it and give up after half a second.
 */
const barrier = (db: Db, orgId: string) =>
  db.transaction(async (tx) => {
    await tx.select().from(creditBalances).where(eq(creditBalances.orgId, orgId)).for('update');
  });

/** Issue one month, unless it or a later one exists, or there is nothing to say. */
async function issueMonth(db: Db, orgId: string, month: string, now: Date): Promise<boolean> {
  const end = periodEnd(month);
  await barrier(db, orgId);
  return db.transaction(
    async (tx) => {
      // One issuer at a time for an organization, so each statement follows the last. Ledger writers
      // never take this lock.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`statements:${orgId}`}, 0))`);
      const previous = await latest(tx, orgId);
      if (previous && previous.month >= month) return false;

      const rows = await movements(tx, orgId, and(sql`${ledgerTransactions.spendAt} < ${end.toISOString()}`, unbilled));
      const opening = previous?.closingMicros ?? 0n;
      const closing = rows.reduce((sum, row) => sum + row.amountMicros, opening);
      if (rows.length === 0 && closing === 0n) return false;

      const [statement] = await tx.insert(statements).values({
        orgId,
        month,
        periodEnd: end,
        openingMicros: opening,
        closingMicros: closing,
        amountDueMicros: closing > 0n ? closing - (closing % CENT) : 0n,
        dueAt: dueDate(end, now),
        issuedAt: now,
      }).returning({ id: statements.id });

      const described = await describe(tx, orgId, rows);
      const lines = rows.map((row, i) => ({
        statementId: statement!.id, orgId, ledgerTxId: row.id, at: row.at, amountMicros: row.amountMicros, ...described[i]!,
      }));
      for (let i = 0; i < lines.length; i += 1000) await tx.insert(statementLines).values(lines.slice(i, i + 1000));
      return true;
    },
    { isolationLevel: 'read committed' },
  );
}

/** Issue every missing statement of one organization for completed months, oldest first. */
export async function issueOrgStatements(db: Db, orgId: string, now: Date): Promise<number> {
  let previous = await latest(db, orgId);
  let month = previous ? monthOf(periodEnd(previous.month)) : '';
  let issued = 0;
  for (;;) {
    // With nothing owed, months without movements have no statement: go straight to the next movement.
    if (!previous || previous.closingMicros === 0n) {
      const [first] = previous ? await unbilledSince(db, orgId, previous.periodEnd, 1) : await movements(db, orgId, undefined, 1);
      if (!first) return issued;
      if (monthOf(first.at) > month) month = monthOf(first.at);
    }
    if (periodEnd(month) > now) return issued;
    if (await issueMonth(db, orgId, month, now)) issued++;
    month = monthOf(periodEnd(month));
    previous = await latest(db, orgId);
  }
}

/** Every organization with a credit line. One that fails is named, and left for the next run. */
export async function issueStatements(db: Db, now: Date): Promise<{ issued: number; failed: number; failedOrgs: string[] }> {
  let issued = 0;
  const failedOrgs: string[] = [];
  const orgs = await db.select({ orgId: creditBalances.orgId }).from(creditBalances);
  for (const { orgId } of orgs) {
    try {
      issued += await issueOrgStatements(db, orgId, now);
    } catch (error) {
      failedOrgs.push(orgId);
      console.error('statements not issued', orgId, safeError(error));
    }
  }
  return { issued, failed: failedOrgs.length, failedOrgs };
}
