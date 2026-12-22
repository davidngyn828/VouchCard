import { bankPayments, type Db } from '@vouchcard/db';
import { NotFoundError, type Ledger } from '@vouchcard/ledger-service';
import { HttpError } from '@vouchcard/request-auth';
import { containsCardNumber } from '@vouchcard/unlock-store';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

export const repaymentSchema = z.strictObject({
  payment_ref: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine((s) => !containsCardNumber(s), 'looks like a card number'),
  org_id: z.uuid(),
  amount_cents: z.number().int().positive().max(100_000_000_000),
});

/** The ledger key and reference of a repayment. */
export const repaymentKey = (paymentRef: string): string => `bank:${paymentRef}`;

/** Post a claimed repayment and mark it so. Safe to repeat: the ledger takes its key once. */
export async function postRepayment(
  { db, ledger }: { db: Db; ledger: Ledger }, paymentRef: string, orgId: string, amount: bigint,
): Promise<void> {
  const key = repaymentKey(paymentRef);
  await ledger.repayBalance({ orgId, idempotencyKey: key, amount, paymentRef: key });
  await db.update(bankPayments).set({ postedAt: sql`now()` })
    .where(and(eq(bankPayments.paymentRef, paymentRef), isNull(bankPayments.postedAt)));
}

/**
 * Post money the bank says has arrived. The reference is claimed first, so it can only ever mean one
 * organization and amount; posting is keyed by it, so a redelivery finishes what was interrupted.
 */
export async function receiveRepayment(
  { db, ledger }: { db: Db; ledger: Ledger },
  { payment_ref, org_id: orgId, amount_cents }: z.infer<typeof repaymentSchema>,
): Promise<{ status: 'POSTED' }> {
  try {
    await ledger.getBalances(orgId);
  } catch (error) {
    if (error instanceof NotFoundError) throw new HttpError(404, 'unknown organization');
    throw error;
  }
  const amount = BigInt(amount_cents) * 10_000n;
  await db.insert(bankPayments).values({ paymentRef: payment_ref, orgId, amountMicros: amount }).onConflictDoNothing();
  const [claimed] = await db.select().from(bankPayments).where(eq(bankPayments.paymentRef, payment_ref));
  if (claimed!.orgId !== orgId || claimed!.amountMicros !== amount) {
    throw new HttpError(409, 'payment reference reused with different content');
  }
  await postRepayment({ db, ledger }, payment_ref, orgId, amount);
  return { status: 'POSTED' };
}
