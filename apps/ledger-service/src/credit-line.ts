import { creditBalances, ledgerAccounts } from '@vouchcard/db';
import { assertAmount, runOperation } from './core';
import type { Ctx, Micros, Move, OpBase, OpResult } from './types';

const ACCOUNT_TYPES = ['CREDIT_LINE_LIMIT', 'AVAILABLE_CREDIT', 'PENDING_AUTH_HOLDS', 'SETTLED_RECEIVABLES'] as const;

export async function setCreditLimit(ctx: Ctx, op: OpBase & { limit: Micros }): Promise<OpResult> {
  assertAmount(op.limit, 0n);
  // Open the line first so there is a row to lock.
  await ctx.db.transaction(async (tx) => {
    await tx.insert(creditBalances)
      .values({ orgId: op.orgId, currency: 'USD', limitMicros: 0n, availableMicros: 0n, heldMicros: 0n, receivableMicros: 0n })
      .onConflictDoNothing();
    await tx.insert(ledgerAccounts)
      .values(ACCOUNT_TYPES.map((accountType) => ({ orgId: op.orgId, accountType, currency: 'USD' })))
      .onConflictDoNothing();
  });

  return runOperation(ctx, { op, type: 'SET_LIMIT', hashInput: { limit: op.limit } }, async (_tx, balances) => {
    const change = op.limit - balances.limit;
    const move: Move =
      change > 0n
        ? { debit: 'CREDIT_LINE_LIMIT', credit: 'AVAILABLE_CREDIT', amount: change }
        : { debit: 'AVAILABLE_CREDIT', credit: 'CREDIT_LINE_LIMIT', amount: -change };
    return { kind: 'record', status: 'POSTED', amount: op.limit, moves: [move], reasons: [], flags: [] };
  });
}
