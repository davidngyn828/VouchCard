import { randomUUID } from 'node:crypto';
import { agentIdentities, holds, principalKeys } from '@vouchcard/db';
import { evaluateMandate } from '@vouchcard/mandate-dsl';
import { eq } from 'drizzle-orm';
import { assertAmount, runOperation } from './core';
import { NotFoundError } from './errors';
import { findMandate } from './mandates';
import { spendFor } from './spend';
import type { Ctx, Micros, OpBase, OpResult } from './types';

export type SpendOp = OpBase & {
  mandateId: string;
  agentDid: string;
  amount: Micros;
  currency: string;
  firstTimeMerchant?: boolean;
  approvalRef?: string;
};

export const reserveHold = (ctx: Ctx, op: SpendOp & { mcc: string }) => spend(ctx, op, 'RESERVE_HOLD', 'card', op.mcc);

export const microDebit = (ctx: Ctx, op: SpendOp) => spend(ctx, op, 'MICRO_DEBIT', 'micro');

async function spend(
  ctx: Ctx,
  op: SpendOp,
  type: 'RESERVE_HOLD' | 'MICRO_DEBIT',
  channel: 'card' | 'micro',
  mcc?: string,
): Promise<OpResult> {
  assertAmount(op.amount);
  const { mandateId, agentDid, amount, currency, firstTimeMerchant, approvalRef } = op;
  const hashInput = { mandateId, agentDid, amount, currency, mcc, firstTimeMerchant, approvalRef };

  return runOperation(ctx, { op, type, hashInput }, async (tx, balances, now) => {
    const mandate = await findMandate(tx, op.orgId, mandateId);
    if (!mandate) throw new NotFoundError('mandate');
    const [key] = await tx.select().from(principalKeys).where(eq(principalKeys.id, mandate.principalKeyId));
    const [agent] = await tx.select().from(agentIdentities).where(eq(agentIdentities.id, mandate.agentId));

    const spent = await spendFor(tx, mandate.chainId, now);
    const evaluation = evaluateMandate(mandate.document, key!.publicKey, {
      now, agentDid, amount, currency, channel, mcc, firstTimeMerchant,
      spentToday: spent.today,
      spentThisMonth: spent.month,
      revoked: mandate.revokedAt !== null,
    });

    const denials: string[] = evaluation.decision === 'DENY' ? [...evaluation.reasons] : [];
    if (agent!.status !== 'ACTIVE') denials.push('AGENT_SUSPENDED');
    if (amount > balances.available) denials.push('INSUFFICIENT_CREDIT');

    const record = { kind: 'record' as const, amount, flags: [], mandateId, approvalRef };
    if (denials.length > 0) return { ...record, status: 'REJECTED', moves: [], reasons: denials };
    if (evaluation.decision === 'ESCALATE' && !approvalRef) return { kind: 'escalate', reasons: evaluation.reasons };

    if (type === 'MICRO_DEBIT') {
      return { ...record, status: 'POSTED', reasons: [], moves: [{ debit: 'AVAILABLE_CREDIT', credit: 'SETTLED_RECEIVABLES', amount }] };
    }
    const holdId = randomUUID();
    await tx.insert(holds).values({ id: holdId, orgId: op.orgId, mandateId, amountMicros: amount, createdAt: now });
    return { ...record, status: 'POSTED', reasons: [], holdId, moves: [{ debit: 'AVAILABLE_CREDIT', credit: 'PENDING_AUTH_HOLDS', amount }] };
  });
}
