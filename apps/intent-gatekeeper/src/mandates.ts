import { MICRO_CEILING_MICROS, parseMicros } from '@vouchcard/mandate-dsl';
import type { Actor } from '@vouchcard/request-auth';
import type { Deps } from './context';
import { largestCartTotal } from './schema';

const least = (...values: bigint[]) => values.reduce((min, value) => (value < min ? value : min));
const atLeastZero = (value: bigint) => (value > 0n ? value : 0n);

/** An agent's own mandates and the most it could spend on each right now. Information only. */
export async function listMandates(deps: Deps, agent: Extract<Actor, { kind: 'agent' }>) {
  const { available, suspended, mandates } = await deps.ledger.agentMandates({ orgId: agent.orgId, agentId: agent.agentId });
  return {
    mandates: mandates.map(({ mandateId, mandate: m, spentToday, spentThisMonth }) => {
      const leftToday = atLeastZero(parseMicros(m.daily_limit) - spentToday);
      const leftThisMonth = atLeastZero(parseMicros(m.monthly_cap) - spentThisMonth);
      const base = suspended ? 0n : atLeastZero(least(parseMicros(m.max_per_tx), leftToday, leftThisMonth, available));
      const microPayments = !m.allowed_mccs || m.allow_micro === true;
      return {
        mandateId,
        objective: m.semantic_objective,
        maxPerTx: m.max_per_tx,
        dailyLimit: m.daily_limit,
        monthlyCap: m.monthly_cap,
        allowedMccs: m.allowed_mccs ?? null,
        blockedMccs: m.blocked_mccs,
        expiresAt: m.expires_at,
        microPayments,
        approvalOver: m.escalation.amount_over ?? null,
        approvalForNewMerchant: m.escalation.first_time_merchant === true,
        leftToday: String(leftToday),
        leftThisMonth: String(leftThisMonth),
        largestCardTotal: String(largestCartTotal(base)),
        largestMicroPayment: String(microPayments ? least(base, MICRO_CEILING_MICROS) : 0n),
      };
    }),
  };
}
