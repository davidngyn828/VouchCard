import { intentClearances, mandates, principalKeys } from '@vouchcard/db';
import { hashRequest } from '@vouchcard/mandate-dsl';
import { and, eq } from 'drizzle-orm';
import type { Actor } from '@vouchcard/request-auth';
import { clock, HttpError, type Deps } from './context';
import { view, type ClearanceRow, type ClearanceView } from './view';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The clearance, if this actor is its agent or its mandate's owner. Anyone else is told it does not exist. */
export async function findVisible(deps: Deps, actor: Actor, id: string): Promise<ClearanceRow> {
  const missing = new HttpError(404, 'not found');
  if (!UUID.test(id)) throw missing;
  const [row] = await deps.db.select().from(intentClearances)
    .where(and(eq(intentClearances.id, id), eq(intentClearances.orgId, actor.orgId)));
  if (!row) throw missing;

  if (actor.kind === 'agent') {
    if (row.agentId !== actor.agentId) throw missing;
  } else {
    const [owner] = await deps.db.select({ principalId: principalKeys.principalId }).from(mandates)
      .innerJoin(principalKeys, eq(mandates.principalKeyId, principalKeys.id))
      .where(and(eq(mandates.id, row.mandateId), eq(mandates.orgId, actor.orgId), eq(mandates.agentId, row.agentId)));
    if (owner?.principalId !== actor.principalId) throw missing;
  }
  return expireIfDue(deps, row);
}

async function expireIfDue(deps: Deps, row: ClearanceRow): Promise<ClearanceRow> {
  if (row.status !== 'PENDING_APPROVAL' || !row.expiresAt || row.expiresAt > clock(deps)) return row;
  const [expired] = await deps.db.update(intentClearances).set({ status: 'EXPIRED' })
    .where(and(eq(intentClearances.id, row.id), eq(intentClearances.status, 'PENDING_APPROVAL')))
    .returning();
  return expired ?? row;
}

export type OwnerView = ClearanceView & { request?: object; requestHash?: string };

export async function getClearance(deps: Deps, actor: Actor, id: string): Promise<OwnerView> {
  const row = await findVisible(deps, actor, id);
  if (actor.kind === 'agent') return view(deps, row, true);
  const request = row.request as object;
  return { ...(await view(deps, row, false)), request, requestHash: hashRequest(request) };
}
