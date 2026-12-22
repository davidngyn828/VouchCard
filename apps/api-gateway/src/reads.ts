import { agentIdentities, intentClearances, mandates } from '@vouchcard/db';
import type { SignedMandate } from '@vouchcard/mandate-dsl';
import { and, asc, desc, eq, gt } from 'drizzle-orm';
import { clock, type GatewayDeps } from './context';
import type { Session } from './session';

export async function overview(deps: GatewayDeps, { orgId }: Session) {
  const balances = await deps.ledger.getBalances(orgId);
  return Object.fromEntries(Object.entries(balances).map(([name, amount]) => [name, amount.toString()]));
}

export const listAgents = (deps: GatewayDeps, { orgId }: Session) =>
  deps.db.select({ did: agentIdentities.did, name: agentIdentities.name, status: agentIdentities.status })
    .from(agentIdentities).where(eq(agentIdentities.orgId, orgId)).orderBy(asc(agentIdentities.createdAt));

/** Purchases waiting for this principal. Expiry is applied when a purchase is read, so filter on it here. */
export async function listApprovals(deps: GatewayDeps, session: Session) {
  const rows = await deps.db
    .select({ clearance: intentClearances, document: mandates.document, agentName: agentIdentities.name })
    .from(intentClearances)
    .innerJoin(mandates, and(eq(mandates.id, intentClearances.mandateId), eq(mandates.agentId, intentClearances.agentId)))
    .innerJoin(agentIdentities, eq(agentIdentities.id, intentClearances.agentId))
    .where(and(
      eq(intentClearances.orgId, session.orgId),
      eq(mandates.principalKeyId, session.principalKeyId),
      eq(intentClearances.status, 'PENDING_APPROVAL'),
      gt(intentClearances.expiresAt, clock(deps)),
    ))
    .orderBy(asc(intentClearances.expiresAt));
  return rows.map(({ clearance, document, agentName }) => ({
    clearanceId: clearance.id,
    request: clearance.request,
    maxAmount: clearance.maxMicros.toString(),
    reasons: clearance.reasons,
    verdict: clearance.verdict,
    objective: (document as SignedMandate).mandate.semantic_objective,
    agentName,
    expiresAt: clearance.expiresAt!.toISOString(),
  }));
}

export async function listMandates(deps: GatewayDeps, session: Session) {
  const rows = await deps.db.select().from(mandates)
    .where(and(eq(mandates.orgId, session.orgId), eq(mandates.principalKeyId, session.principalKeyId)))
    .orderBy(desc(mandates.createdAt), desc(mandates.id));
  const spent = new Map<string, { spentToday: string; spentThisMonth: string }>();
  for (const agentId of new Set(rows.map((row) => row.agentId))) {
    const live = await deps.ledger.agentMandates({ orgId: session.orgId, agentId });
    for (const m of live.mandates) {
      spent.set(m.mandateId, { spentToday: m.spentToday.toString(), spentThisMonth: m.spentThisMonth.toString() });
    }
  }
  const now = clock(deps);
  return rows.map((row) => {
    const document = row.document as SignedMandate;
    return {
      mandate: document.mandate,
      state: row.revokedAt ? 'REVOKED' : row.expiresAt <= now ? 'EXPIRED' : 'LIVE',
      ...spent.get(row.id),
      ...('passkey' in document ? { credentialId: document.passkey.credentialId } : {}),
      createdAt: row.createdAt.toISOString(),
    };
  });
}
