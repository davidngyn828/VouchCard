import { agentIdentities, intentClearances } from '@vouchcard/db';
import { hashRequest, verifyDecision, type Decision } from '@vouchcard/mandate-dsl';
import { and, eq, gt } from 'drizzle-orm';
import type { Actor } from '@vouchcard/request-auth';
import { clock, HttpError, type Deps } from './context';
import { issue, setStatus } from './issue';
import type { ClearRequest } from './schema';
import { findVisible } from './read';
import { view, type ClearanceRow, type ClearanceView } from './view';

type Owner = Extract<Actor, { kind: 'principal' }>;

export async function decide(
  deps: Deps,
  owner: Owner,
  id: string,
  input: { decision: Decision['decision']; signature: string },
): Promise<ClearanceView> {
  const row = await findVisible(deps, owner, id);
  const signed: Decision = {
    clearanceId: row.id,
    requestHash: hashRequest(row.request as object),
    maxMicros: row.maxMicros.toString(),
    decision: input.decision,
  };
  if (!verifyDecision(signed, input.signature, owner.publicKey)) throw new HttpError(401, 'unauthorized');

  // One conditional update, so only one decision can ever take a pending clearance.
  const [taken] = await deps.db.update(intentClearances)
    .set({
      status: input.decision === 'APPROVE' ? 'PROCESSING' : 'REJECTED',
      decisionSignature: input.signature,
    })
    .where(and(
      eq(intentClearances.id, row.id),
      eq(intentClearances.status, 'PENDING_APPROVAL'),
      gt(intentClearances.expiresAt, clock(deps)),
    ))
    .returning();
  if (!taken) throw new HttpError(409, 'already decided or expired');
  if (input.decision === 'REJECT') return view(deps, taken, false);

  try {
    return await view(deps, await approve(deps, taken), false);
  } catch (error) {
    await setStatus(deps, taken.id, { status: 'DENIED', reasons: ['INTERNAL_ERROR'] }).catch(() => {});
    throw error;
  }
}

async function approve(deps: Deps, row: ClearanceRow): Promise<ClearanceRow> {
  const [agent] = await deps.db.select().from(agentIdentities).where(eq(agentIdentities.id, row.agentId));
  const request = row.request as ClearRequest;
  // Hours may not have passed, but the mandate, budget or agent may have changed.
  const preview = await deps.ledger.previewSpend({
    orgId: row.orgId, mandateId: row.mandateId, agentDid: agent!.did, amount: row.maxMicros,
    currency: request.currency, mcc: request.mcc, firstTimeMerchant: row.firstTimeMerchant,
  });
  if (preview.decision === 'DENY') return setStatus(deps, row.id, { status: 'DENIED', reasons: preview.reasons });
  return issue(deps, row, agent!.did, row.id);
}
