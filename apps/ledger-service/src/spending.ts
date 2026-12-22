import { randomUUID } from 'node:crypto';
import { agentIdentities, creditBalances, holds, principalKeys } from '@vouchcard/db';
import { evaluateMandate } from '@vouchcard/mandate-dsl';
import { eq } from 'drizzle-orm';
import { assertAmount, runOperation } from './core';
import { NotFoundError } from './errors';
import { findMandate, signerFor } from './mandates';
import { spendFor } from './spend';
import type { Ctx, Micros, OpBase, OpResult, Tx } from './types';

export type SpendOp = OpBase & {
  mandateId: string;
  agentDid: string;
  amount: Micros;
  currency: string;
  firstTimeMerchant?: boolean;
  approvalRef?: string;
};

export const reserveHold = (ctx: Ctx, op: SpendOp & { mcc: string; clearanceId?: string }) =>
  spend(ctx, op, 'RESERVE_HOLD', 'card', op.mcc, op.clearanceId);

/** A micro-payment reserved now and captured once it is known to have happened. */
export const reserveMicroHold = (ctx: Ctx, op: SpendOp & { payee: string }) => spend(ctx, op, 'RESERVE_HOLD', 'micro');

export const microDebit = (ctx: Ctx, op: SpendOp) => spend(ctx, op, 'MICRO_DEBIT', 'micro');

type Check = Pick<SpendOp, 'mandateId' | 'agentDid' | 'amount' | 'currency' | 'firstTimeMerchant'> & { orgId: string; payee?: string };

/** Every reason a spend would be refused. Shared by the real operations and the preview. */
async function assess(tx: Tx, check: Check, channel: 'card' | 'micro', mcc: string | undefined, available: Micros, now: Date) {
  const mandate = await findMandate(tx, check.orgId, check.mandateId);
  if (!mandate) throw new NotFoundError('mandate');
  const [key] = await tx.select().from(principalKeys).where(eq(principalKeys.id, mandate.principalKeyId));
  const [agent] = await tx.select().from(agentIdentities).where(eq(agentIdentities.id, mandate.agentId));

  const spent = await spendFor(tx, mandate.chainId, now);
  const { agentDid, amount, currency, firstTimeMerchant, payee } = check;
  const evaluation = evaluateMandate(mandate.document, await signerFor(tx, key!, mandate.document as object, 'spend'), {
    now, agentDid, amount, currency, channel, mcc, firstTimeMerchant, payee,
    spentToday: spent.today,
    spentThisMonth: spent.month,
    revoked: mandate.revokedAt !== null,
  });

  const denials: string[] = evaluation.decision === 'DENY' ? [...evaluation.reasons] : [];
  if (agent!.status !== 'ACTIVE') denials.push('AGENT_SUSPENDED');
  if (amount > available) denials.push('INSUFFICIENT_CREDIT');
  return { denials, evaluation };
}

/** What `reserveHold` would say now. Takes no lock and writes nothing, so it promises nothing. */
export async function previewSpend(
  ctx: Ctx,
  query: Check & { mcc: string },
): Promise<{ decision: 'ALLOW' | 'ESCALATE' | 'DENY'; reasons: string[] }> {
  assertAmount(query.amount);
  return ctx.db.transaction(
    async (tx) => {
      const [line] = await tx.select().from(creditBalances).where(eq(creditBalances.orgId, query.orgId));
      if (!line) throw new NotFoundError('no credit line: call setCreditLimit first');
      const { denials, evaluation } = await assess(tx, query, 'card', query.mcc, line.availableMicros, ctx.now());
      if (denials.length > 0) return { decision: 'DENY' as const, reasons: denials };
      return { decision: evaluation.decision, reasons: [...evaluation.reasons] };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

async function spend(
  ctx: Ctx,
  op: SpendOp & { payee?: string },
  type: 'RESERVE_HOLD' | 'MICRO_DEBIT',
  channel: 'card' | 'micro',
  mcc?: string,
  clearanceId?: string,
): Promise<OpResult> {
  assertAmount(op.amount);
  const { mandateId, agentDid, amount, currency, firstTimeMerchant, approvalRef, payee } = op;
  const hashInput = { mandateId, agentDid, amount, currency, mcc, firstTimeMerchant, approvalRef, clearanceId, payee };

  return runOperation(ctx, { op, type, hashInput }, async (tx, balances, now) => {
    const { denials, evaluation } = await assess(tx, op, channel, mcc, balances.available, now);
    // Under the lock, so two holds for one clearance cannot both pass.
    if (clearanceId) {
      const [used] = await tx.select({ id: holds.id }).from(holds).where(eq(holds.clearanceId, clearanceId));
      if (used) denials.push('CLEARANCE_ALREADY_USED');
    }

    const record = { kind: 'record' as const, amount, flags: [], mandateId, approvalRef };
    if (denials.length > 0) return { ...record, status: 'REJECTED', moves: [], reasons: denials };
    if (evaluation.decision === 'ESCALATE' && !approvalRef) return { kind: 'escalate', reasons: evaluation.reasons };

    if (type === 'MICRO_DEBIT') {
      return { ...record, status: 'POSTED', reasons: [], moves: [{ debit: 'AVAILABLE_CREDIT', credit: 'SETTLED_RECEIVABLES', amount }] };
    }
    const holdId = randomUUID();
    await tx.insert(holds).values({ id: holdId, orgId: op.orgId, mandateId, amountMicros: amount, clearanceId, createdAt: now });
    return { ...record, status: 'POSTED', reasons: [], holdId, moves: [{ debit: 'AVAILABLE_CREDIT', credit: 'PENDING_AUTH_HOLDS', amount }] };
  });
}
