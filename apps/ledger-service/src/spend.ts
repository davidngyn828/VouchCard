import { holds, ledgerTransactions, mandates } from '@vouchcard/db';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Micros, Tx } from './types';

/**
 * No upper time bound: clock skew between instances must never hide recent spend.
 * Spend by a mandate and everything it replaced, in the UTC day and month of `now`. Call under the lock.
 */
export async function spendFor(tx: Tx, chainId: string, now: Date): Promise<{ today: Micros; month: Micros }> {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const chain = tx.select({ id: mandates.id }).from(mandates).where(eq(mandates.chainId, chainId));

  const sumSince = async (since: Date): Promise<Micros> => {
    const [held] = await tx
      .select({
        total: sql<string>`coalesce(sum(${holds.amountMicros} - ${holds.releasedMicros} + ${holds.overCapturedMicros}), 0)`,
      })
      .from(holds)
      .where(and(inArray(holds.mandateId, chain), gte(holds.createdAt, since)));
    const [posted] = await tx
      .select({ total: sql<string>`coalesce(sum(${ledgerTransactions.amountMicros}), 0)` })
      .from(ledgerTransactions)
      .where(and(
        inArray(ledgerTransactions.mandateId, chain),
        inArray(ledgerTransactions.type, ['MICRO_DEBIT', 'FORCE_POST']),
        eq(ledgerTransactions.status, 'POSTED'),
        gte(ledgerTransactions.spendAt, since),
      ));
    return BigInt(held!.total) + BigInt(posted!.total);
  };

  return { today: await sumSince(dayStart), month: await sumSince(monthStart) };
}
