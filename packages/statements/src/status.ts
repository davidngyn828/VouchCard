import { ledgerTransactions, statementLines, statements, type Db } from '@vouchcard/db';
import { sql } from './db';
import { movements } from './entries';

export type Status = { status: 'DUE' | 'PAID' | 'OVERDUE'; paidAt: Date | null };

/**
 * Worked out from the books each time, so it cannot disagree with them: a statement is paid once the
 * repayments and refunds that are on neither it nor an earlier one reach its amount due.
 */
export async function statementStatus(db: Db, statement: typeof statements.$inferSelect, now: Date): Promise<Status> {
  const { orgId, month, amountDueMicros, dueAt } = statement;
  if (amountDueMicros === 0n) return { status: 'PAID', paidAt: null };

  const notYetBilled = sql`not exists (
    select 1 from ${statementLines} join ${statements} on ${statements.id} = ${statementLines.statementId}
    where ${statementLines.ledgerTxId} = ${ledgerTransactions.id} and ${statements.month} <= ${month})`;
  let paid = 0n;
  for (const movement of await movements(db, orgId, notYetBilled)) {
    if (movement.amountMicros > 0n) continue;
    paid -= movement.amountMicros;
    if (paid >= amountDueMicros) return { status: 'PAID', paidAt: movement.at };
  }
  return { status: now > dueAt ? 'OVERDUE' : 'DUE', paidAt: null };
}
