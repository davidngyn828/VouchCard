import { bankPayments, ledgerTransactions, type Db } from '@vouchcard/db';
import type { Ledger } from '@vouchcard/ledger-service';
import { safeError } from '@vouchcard/unlock-store';
import { and, asc, eq, isNull, lt, sql } from 'drizzle-orm';
import { repaymentKey } from './repay';

/** Post the repayments that were claimed and never posted, as a redelivery would: the bank may not send one. */
export async function replayRepayments(
  { db, ledger }: { db: Db; ledger: Ledger }, before: Date,
): Promise<{ posted: number; failed: number }> {
  const rows = await db.select({
    ref: bankPayments.paymentRef, orgId: bankPayments.orgId, amount: bankPayments.amountMicros,
  }).from(bankPayments)
    .leftJoin(ledgerTransactions, and(
      eq(ledgerTransactions.orgId, bankPayments.orgId),
      eq(ledgerTransactions.idempotencyKey, sql`'bank:' || ${bankPayments.paymentRef}`),
    ))
    .where(and(isNull(ledgerTransactions.id), lt(bankPayments.createdAt, before)))
    .orderBy(asc(bankPayments.createdAt));
  const result = { posted: 0, failed: 0 };
  for (const { ref, orgId, amount } of rows) {
    try {
      const key = repaymentKey(ref);
      await ledger.repayBalance({ orgId, idempotencyKey: key, amount, paymentRef: key });
      result.posted++;
    } catch (error) {
      result.failed++;
      console.error('repayment not posted', ref, safeError(error));
    }
  }
  return result;
}
