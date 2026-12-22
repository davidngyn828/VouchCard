import { payments, type Db } from '@vouchcard/db';
import { HoldClosedError, type Ledger } from '@vouchcard/ledger-service';
import type { Chain } from '@vouchcard/rail-adapters';
import { safeError } from '@vouchcard/unlock-store';
import { and, eq, lt, or } from 'drizzle-orm';

/** How long past a signature's expiry to wait before believing it was never used. */
export const FREE_MARGIN_MS = 60_000;
/** A request still unsigned after this long will not be allowed to finish. */
export const STALE_RECEIVED_MS = 5 * 60_000;

export type PaymentDeps = { db: Db; ledger: Ledger; chain: Chain; now?: () => Date };
export type PaymentResult = { paid: number; freed: number; failed: number };
/** What resolving needs. The signed header stays in the database. */
const wanted = {
  id: payments.id, orgId: payments.orgId, state: payments.state, network: payments.network, asset: payments.asset,
  payer: payments.payer, nonce: payments.nonce, holdId: payments.holdId, amountMicros: payments.amountMicros,
  validBefore: payments.validBefore,
};
type Payment = Pick<typeof payments.$inferSelect, keyof typeof wanted>;

/**
 * Bill every signed payment the chain shows as used, and free every one that expired unused.
 * Safe to run twice at once, and to run again after stopping anywhere.
 */
export async function resolvePayments(deps: PaymentDeps): Promise<PaymentResult> {
  const { db } = deps;
  // Read once, before any chain call: "expired" must be true before the chain is asked, not after.
  const now = (deps.now?.() ?? new Date()).getTime();
  const result: PaymentResult = { paid: 0, freed: 0, failed: 0 };

  const open = await db.select(wanted).from(payments).where(or(
    eq(payments.state, 'SIGNED'),
    and(eq(payments.state, 'RECEIVED'), lt(payments.createdAt, new Date(now - STALE_RECEIVED_MS))),
  ));

  for (const payment of open) {
    try {
      const outcome = payment.state === 'SIGNED' ? await resolveSigned(deps, payment, now) : await giveUp(deps, payment);
      if (outcome) result[outcome]++;
    } catch (error) {
      result.failed++;
      console.error('payment not resolved', payment.id, safeError(error));
    }
  }
  return result;
}

async function move(db: Db, id: string, from: 'RECEIVED' | 'SIGNED', to: 'PAID' | 'FREED'): Promise<boolean> {
  const rows = await db.update(payments).set({ state: to })
    .where(and(eq(payments.id, id), eq(payments.state, from))).returning({ id: payments.id });
  return rows.length === 1;
}

async function release({ ledger }: PaymentDeps, { id, orgId }: Payment, holdId: string): Promise<void> {
  try {
    await ledger.releaseHold({ orgId, idempotencyKey: `x402:release:${id}`, holdId });
  } catch (error) {
    if (!(error instanceof HoldClosedError)) throw error;
  }
}

async function resolveSigned(deps: PaymentDeps, payment: Payment, now: number): Promise<'paid' | 'freed' | undefined> {
  const { db, ledger, chain } = deps;
  const { id, orgId, network, asset, payer, nonce, holdId, amountMicros } = payment;
  const expired = now > payment.validBefore.getTime() + FREE_MARGIN_MS;

  if (await chain.isUsed({ network, asset, payer, nonce })) {
    // Bill first: if we stop here, the same key and reference post nothing more next time.
    await ledger.captureHold({
      orgId, idempotencyKey: `x402:capture:${id}`, holdId: holdId!, amount: amountMicros, settlementRef: `x402:${id}`,
    });
    return (await move(db, id, 'SIGNED', 'PAID')) ? 'paid' : undefined;
  }
  if (!expired) return undefined;
  if (holdId) await release(deps, payment, holdId);
  return (await move(db, id, 'SIGNED', 'FREED')) ? 'freed' : undefined;
}

/** A request that never finished. Claiming the row first means it can no longer hand out a header. */
async function giveUp(deps: PaymentDeps, payment: Payment): Promise<'freed' | undefined> {
  if (!(await move(deps.db, payment.id, 'RECEIVED', 'FREED'))) return undefined;
  const reserved = await deps.ledger.findOperation({ orgId: payment.orgId, idempotencyKey: `x402:${payment.id}` });
  if (reserved?.holdId) await release(deps, payment, reserved.holdId);
  return 'freed';
}
