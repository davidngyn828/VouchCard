import { ledgerAccounts, ledgerEntries, ledgerTransactions, statementLines } from '@vouchcard/db';
import { and, asc, eq, sql, type Db, type SQL } from './db';

/** What one ledger transaction did to what is owed: positive is more owed. */
const net = sql<string>`sum(case when ${ledgerEntries.direction} = 'CREDIT' then ${ledgerEntries.amountMicros} else -${ledgerEntries.amountMicros} end)`;

export type Movement = {
  id: string;
  type: string;
  externalRef: string | null;
  at: Date;
  amountMicros: bigint;
};

/** Every transaction of the organization that changed what is owed and matches `where`, oldest first. */
export async function movements(db: Db, orgId: string, where?: SQL, limit?: number): Promise<Movement[]> {
  const query = db
    .select({
      id: ledgerTransactions.id, type: ledgerTransactions.type, externalRef: ledgerTransactions.externalRef,
      at: ledgerTransactions.spendAt, net,
    })
    .from(ledgerEntries)
    .innerJoin(ledgerAccounts, and(
      eq(ledgerEntries.accountId, ledgerAccounts.id),
      eq(ledgerAccounts.orgId, orgId),
      eq(ledgerAccounts.accountType, 'SETTLED_RECEIVABLES'),
    ))
    .innerJoin(ledgerTransactions, eq(ledgerEntries.ledgerTxId, ledgerTransactions.id))
    .where(and(eq(ledgerTransactions.orgId, orgId), where))
    .groupBy(ledgerTransactions.id)
    .having(sql`${net} <> 0`)
    .orderBy(asc(ledgerTransactions.spendAt), asc(ledgerTransactions.id));
  const rows = await (limit === undefined ? query : query.limit(limit));
  return rows.map(({ net, ...row }) => ({ ...row, amountMicros: BigInt(net) }));
}

export const unbilled = sql`not exists (select 1 from ${statementLines} where ${statementLines.ledgerTxId} = ${ledgerTransactions.id})`;

/** How far before a billed month's end a transaction could be dated and still be on no statement. */
const CLOCK_SLACK = 24 * 60 * 60_000;

/**
 * What is on no statement yet, without searching the history already billed. Issuing waits for every
 * write under way, so anything missed by it is dated after the month it billed, give or take a clock.
 * Whatever a clock puts further back still goes on the next statement, which takes everything unbilled.
 */
export function unbilledSince(db: Db, orgId: string, periodEnd: Date, limit?: number): Promise<Movement[]> {
  const from = new Date(periodEnd.getTime() - CLOCK_SLACK).toISOString();
  return movements(db, orgId, and(sql`${ledgerTransactions.spendAt} >= ${from}`, unbilled), limit);
}
