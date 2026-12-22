import { agentIdentities, creditBalances, mandates } from '@vouchcard/db';
import type { Mandate, SignedMandate } from '@vouchcard/mandate-dsl';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { NotFoundError } from './errors';
import { spendFor } from './spend';
import type { Ctx, Micros } from './types';

export type AgentMandates = {
  available: Micros;
  suspended: boolean;
  mandates: { mandateId: string; mandate: Mandate; spentToday: Micros; spentThisMonth: Micros }[];
};

/** The agent's mandates that can still be spent on, with what has been spent, as authorization counts it. */
export async function agentMandates(ctx: Ctx, input: { orgId: string; agentId: string }): Promise<AgentMandates> {
  return ctx.db.transaction(
    async (tx) => {
      const [line] = await tx.select().from(creditBalances).where(eq(creditBalances.orgId, input.orgId));
      if (!line) throw new NotFoundError('no credit line: call setCreditLimit first');
      const [agent] = await tx.select().from(agentIdentities)
        .where(and(eq(agentIdentities.orgId, input.orgId), eq(agentIdentities.id, input.agentId)));
      if (!agent) throw new NotFoundError('agent');
      const now = ctx.now();
      const rows = await tx.select().from(mandates)
        .where(and(
          eq(mandates.orgId, input.orgId), eq(mandates.agentId, input.agentId),
          isNull(mandates.revokedAt), gt(mandates.expiresAt, now),
        ))
        .orderBy(asc(mandates.createdAt), asc(mandates.id));
      const live: AgentMandates['mandates'] = [];
      for (const row of rows) {
        const spent = await spendFor(tx, row.chainId, now);
        live.push({
          mandateId: row.id, mandate: (row.document as SignedMandate).mandate,
          spentToday: spent.today, spentThisMonth: spent.month,
        });
      }
      return { available: line.availableMicros, suspended: agent.status !== 'ACTIVE', mandates: live };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
