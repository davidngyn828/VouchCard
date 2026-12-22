import { ledgerTransactions } from '@vouchcard/db';
import { and, eq } from 'drizzle-orm';
import { toResult } from './core';
import type { Ctx, OpResult } from './types';

export async function findOperation(ctx: Ctx, query: { orgId: string; idempotencyKey: string }): Promise<OpResult | undefined> {
  const [row] = await ctx.db.select().from(ledgerTransactions).where(
    and(eq(ledgerTransactions.orgId, query.orgId), eq(ledgerTransactions.idempotencyKey, query.idempotencyKey)),
  );
  return row && toResult(row);
}
