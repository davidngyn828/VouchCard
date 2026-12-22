import { bankPayments, type Db } from '@vouchcard/db';
import type { Ledger } from '@vouchcard/ledger-service';
import { safeError } from '@vouchcard/unlock-store';
import { and, asc, isNull, lt } from 'drizzle-orm';
import { postRepayment } from './repay';

/** Post the repayments that were claimed and never posted, as a redelivery would: the bank may not send one. */
export async function replayRepayments(
  deps: { db: Db; ledger: Ledger }, before: Date, batch = 500,
): Promise<{ posted: number; failed: number }> {
  const result = { posted: 0, failed: 0 };
  // One run posts at most a batch, so that it ends in good time. A posted row leaves the query and a failed
  // one stays at its front, so failures are stepped over and never hold back the rest.
  while (result.posted < batch) {
    const rows = await deps.db.select().from(bankPayments)
      .where(and(isNull(bankPayments.postedAt), lt(bankPayments.createdAt, before)))
      .orderBy(asc(bankPayments.createdAt), asc(bankPayments.paymentRef))
      .limit(batch - result.posted).offset(result.failed);
    if (rows.length === 0) break;
    for (const { paymentRef, orgId, amountMicros } of rows) {
      try {
        await postRepayment(deps, paymentRef, orgId, amountMicros);
        result.posted++;
      } catch (error) {
        result.failed++;
        console.error('repayment not posted', paymentRef, safeError(error));
      }
    }
  }
  return result;
}
