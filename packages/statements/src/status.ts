import { statementLines, statements, type Db } from '@vouchcard/db';
import { and, asc, desc, eq, sql } from './db';
import { unbilledSince } from './entries';

export type Status = { status: 'DUE' | 'PAID' | 'OVERDUE'; paidAt: Date | null };
type Statement = typeof statements.$inferSelect;

/**
 * Worked out from the books each time, so it cannot disagree with them: a statement is paid once the
 * repayments and refunds that are on neither it nor an earlier one reach its amount due. Those are the
 * lines of later statements and what is not billed yet, so billed history before it is never read.
 * All of one organization's statements, in the order given.
 */
export async function statementStatuses(db: Db, orgId: string, wanted: Statement[], now: Date): Promise<Status[]> {
  if (wanted.length === 0) return [];
  const [latest] = await db.select().from(statements).where(eq(statements.orgId, orgId)).orderBy(desc(statements.month)).limit(1);
  const oldest = wanted.reduce((min, statement) => (statement.month < min ? statement.month : min), wanted[0]!.month);

  // Read what is unbilled first: anything billed meanwhile then shows up among the lines too, not in neither.
  const open = await unbilledSince(db, orgId, latest!.periodEnd);
  const billed = await db
    .select({
      id: statementLines.ledgerTxId, month: statements.month, at: statementLines.at, amountMicros: statementLines.amountMicros,
    })
    .from(statementLines)
    .innerJoin(statements, eq(statements.id, statementLines.statementId))
    .where(and(
      eq(statements.orgId, orgId),
      sql`${statements.month} > ${oldest}`,
      sql`${statementLines.amountMicros} < 0`,
    ))
    .orderBy(asc(statementLines.at), asc(statementLines.ledgerTxId));

  const onALine = new Set(billed.map((line) => line.id));
  const credits = [
    ...billed,
    ...open.filter((row) => row.amountMicros < 0n && !onALine.has(row.id)).map((row) => ({ ...row, month: null })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));

  return wanted.map(({ month, amountDueMicros, dueAt }) => {
    if (amountDueMicros === 0n) return { status: 'PAID', paidAt: null };
    let paid = 0n;
    for (const credit of credits) {
      if (credit.month !== null && credit.month <= month) continue;
      paid -= credit.amountMicros;
      if (paid >= amountDueMicros) return { status: 'PAID', paidAt: credit.at };
    }
    return { status: now > dueAt ? 'OVERDUE' : 'DUE', paidAt: null };
  });
}

export async function statementStatus(db: Db, statement: Statement, now: Date): Promise<Status> {
  return (await statementStatuses(db, statement.orgId, [statement], now))[0]!;
}
