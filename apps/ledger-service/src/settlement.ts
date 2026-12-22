import { holds } from '@vouchcard/db';
import { and, eq } from 'drizzle-orm';
import { assertAmount, runOperation } from './core';
import { HoldClosedError, InvalidRequestError, NotFoundError } from './errors';
import { findMandate } from './mandates';
import type { Ctx, Micros, Move, OpBase, OpResult, Tx } from './types';

async function findHold(tx: Tx, orgId: string, holdId: string) {
  const [hold] = await tx.select().from(holds).where(and(eq(holds.id, holdId), eq(holds.orgId, orgId)));
  if (!hold) throw new NotFoundError('hold');
  const remaining = hold.status === 'OPEN' ? hold.amountMicros - hold.capturedMicros - hold.releasedMicros : 0n;
  return { ...hold, remaining };
}

const posted = { kind: 'record' as const, status: 'POSTED' as const, reasons: [] as string[] };

function requireRef(ref: string): string {
  if (typeof ref !== 'string' || ref === '') throw new InvalidRequestError('external reference required');
  return ref;
}

/** A capture has already happened at the network, so it is never refused for amount or hold state. */
export async function captureHold(
  ctx: Ctx,
  op: OpBase & { holdId: string; amount: Micros; settlementRef: string; final?: boolean },
): Promise<OpResult> {
  assertAmount(op.amount);
  const { holdId, amount, final = true } = op;
  const externalRef = requireRef(op.settlementRef);

  return runOperation(ctx, { op, type: 'CAPTURE_PARTIAL', externalRef, hashInput: { holdId, amount, final, externalRef } }, async (tx) => {
    const hold = await findHold(tx, op.orgId, holdId);
    const fromHold = amount < hold.remaining ? amount : hold.remaining;
    const excess = amount - fromHold;
    const released = final ? hold.remaining - fromHold : 0n;

    await tx.update(holds).set({
      capturedMicros: hold.capturedMicros + fromHold,
      releasedMicros: hold.releasedMicros + released,
      overCapturedMicros: hold.overCapturedMicros + excess,
      status: final ? 'CLOSED' : hold.status,
    }).where(eq(holds.id, holdId));

    const moves: Move[] = [
      { debit: 'PENDING_AUTH_HOLDS', credit: 'SETTLED_RECEIVABLES', amount: fromHold },
      { debit: 'AVAILABLE_CREDIT', credit: 'SETTLED_RECEIVABLES', amount: excess },
      { debit: 'PENDING_AUTH_HOLDS', credit: 'AVAILABLE_CREDIT', amount: released },
    ];
    return { ...posted, amount, moves, holdId, mandateId: hold.mandateId, flags: excess > 0n ? ['OVER_CAPTURE'] : [] };
  });
}

/** Releases `amount`, or all that remains. Captured money is never touched. */
export async function releaseHold(ctx: Ctx, op: OpBase & { holdId: string; amount?: Micros }): Promise<OpResult> {
  const { holdId, amount } = op;
  if (amount !== undefined) assertAmount(amount);
  return runOperation(ctx, { op, type: 'RELEASE_HOLD', hashInput: { holdId, amount } }, async (tx) => {
    const hold = await findHold(tx, op.orgId, holdId);
    if (hold.status === 'CLOSED') throw new HoldClosedError('hold is closed');
    const released = amount !== undefined && amount < hold.remaining ? amount : hold.remaining;
    await tx.update(holds)
      .set({ releasedMicros: hold.releasedMicros + released, status: released === hold.remaining ? 'CLOSED' : 'OPEN' })
      .where(eq(holds.id, holdId));
    const moves: Move[] = [{ debit: 'PENDING_AUTH_HOLDS', credit: 'AVAILABLE_CREDIT', amount: released }];
    return { ...posted, amount: released, moves, holdId, mandateId: hold.mandateId, flags: [] };
  });
}

/** Money back from the merchant. Never refused: beyond what is owed, it leaves a credit balance. */
export async function refund(ctx: Ctx, op: OpBase & { amount: Micros; refundRef: string }): Promise<OpResult> {
  assertAmount(op.amount);
  const { amount } = op;
  const externalRef = requireRef(op.refundRef);

  return runOperation(ctx, { op, type: 'REFUND', externalRef, hashInput: { amount, externalRef } }, async () => {
    const moves: Move[] = [{ debit: 'SETTLED_RECEIVABLES', credit: 'AVAILABLE_CREDIT', amount }];
    return { ...posted, amount, moves, flags: [] };
  });
}

export async function repayBalance(ctx: Ctx, op: OpBase & { amount: Micros; paymentRef: string }): Promise<OpResult> {
  assertAmount(op.amount);
  const { amount } = op;
  const externalRef = requireRef(op.paymentRef);

  return runOperation(ctx, { op, type: 'REPAY_BALANCE', externalRef, hashInput: { amount, externalRef } }, async (_tx, balances) => {
    if (amount > balances.receivable) throw new InvalidRequestError('repayment exceeds amount owed');
    const moves: Move[] = [{ debit: 'SETTLED_RECEIVABLES', credit: 'AVAILABLE_CREDIT', amount }];
    return { ...posted, amount, moves, flags: [] };
  });
}

/** A settlement with no authorization: recorded even if it takes available credit below zero. */
export async function forcePost(
  ctx: Ctx,
  op: OpBase & { amount: Micros; settlementRef: string; cardRef?: string; mandateId?: string },
): Promise<OpResult> {
  assertAmount(op.amount);
  const { amount, cardRef, mandateId } = op;
  const externalRef = requireRef(op.settlementRef);

  return runOperation(ctx, { op, type: 'FORCE_POST', externalRef, hashInput: { amount, cardRef, mandateId, externalRef } }, async (tx) => {
    if (mandateId && !(await findMandate(tx, op.orgId, mandateId))) throw new NotFoundError('mandate');
    const moves: Move[] = [{ debit: 'AVAILABLE_CREDIT', credit: 'SETTLED_RECEIVABLES', amount }];
    return { ...posted, amount, moves, mandateId, cardRef, flags: ['FORCE_POST'] };
  });
}
