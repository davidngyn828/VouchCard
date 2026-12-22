import { creditBalances, ledgerAccounts, ledgerEntries } from '@vouchcard/db';
import { eq, sql } from 'drizzle-orm';
import { effect, toBalances } from './core';
import { NotFoundError } from './errors';
import type { Balances, Ctx } from './types';

export async function getBalances(ctx: Ctx, orgId: string): Promise<Balances> {
  const [row] = await ctx.db.select().from(creditBalances).where(eq(creditBalances.orgId, orgId));
  if (!row) throw new NotFoundError('no credit line: call setCreditLimit first');
  return toBalances(row);
}

/** Balances recomputed from the entries alone, for reconciliation. */
export async function entryTotals(ctx: Ctx, orgId: string): Promise<Balances> {
  const rows = await ctx.db
    .select({
      account: ledgerAccounts.accountType,
      direction: ledgerEntries.direction,
      total: sql<string>`sum(${ledgerEntries.amountMicros})`,
    })
    .from(ledgerEntries)
    .innerJoin(ledgerAccounts, eq(ledgerEntries.accountId, ledgerAccounts.id))
    .where(eq(ledgerAccounts.orgId, orgId))
    .groupBy(ledgerAccounts.accountType, ledgerEntries.direction);
  const totals: Balances = { limit: 0n, available: 0n, held: 0n, receivable: 0n };
  for (const row of rows) {
    const { field, delta } = effect(row.account, row.direction, BigInt(row.total));
    totals[field] += delta;
  }
  return totals;
}
