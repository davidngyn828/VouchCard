import { ledgerAccounts, ledgerEntries, ledgerTransactions } from '@vouchcard/db';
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
export async function movements(db: Db, orgId: string, where?: SQL): Promise<Movement[]> {
  const rows = await db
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
    .where(where)
    .groupBy(ledgerTransactions.id)
    .having(sql`${net} <> 0`)
    .orderBy(asc(ledgerTransactions.spendAt), asc(ledgerTransactions.id));
  return rows.map(({ net, ...row }) => ({ ...row, amountMicros: BigInt(net) }));
}
