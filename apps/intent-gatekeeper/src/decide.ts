import { agentIdentities, intentClearances, passkeys, principalKeys } from '@vouchcard/db';
import { decisionBytes, hashRequest, verifyDecision, verifyPasskey, type Decision, type PasskeyProof } from '@vouchcard/mandate-dsl';
import { and, eq, gt, isNull } from 'drizzle-orm';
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
  if (!verifyDecision(whatIsSigned(row, input.decision), input.signature, owner.publicKey)) {
    throw new HttpError(401, 'unauthorized');
  }
  return apply(deps, row, input.decision, input.signature);
}

/**
 * The same decision, proved by one of the principal's passkeys. The assertion is the whole
 * authentication, so everything that could be probed for answers alike.
 */
export async function decideWithPasskey(
  deps: Deps,
  id: string,
  input: { decision: Decision['decision']; passkey: PasskeyProof },
): Promise<ClearanceView> {
  const refused = () => new HttpError(401, 'unauthorized');
  const [found] = await deps.db
    .select({
      orgId: passkeys.orgId, principalId: principalKeys.principalId, ed25519: principalKeys.publicKey,
      publicKeyPem: passkeys.publicKey, rpId: passkeys.rpId, origin: passkeys.origin,
    })
    .from(passkeys)
    .innerJoin(principalKeys, eq(passkeys.principalKeyId, principalKeys.id))
    .where(and(eq(passkeys.credentialId, input.passkey.credentialId), isNull(passkeys.removedAt)));
  if (!found) throw refused();

  const owner: Owner = { kind: 'principal', orgId: found.orgId, principalId: found.principalId, publicKey: found.ed25519 };
  const row = await findVisible(deps, owner, id).catch((error) => {
    throw error instanceof HttpError && error.statusCode === 404 ? refused() : error;
  });
  const key = { ...found, credentialId: input.passkey.credentialId };
  if (!verifyPasskey(decisionBytes(whatIsSigned(row, input.decision)), input.passkey, key)) throw refused();
  return apply(deps, row, input.decision, JSON.stringify(input.passkey));
}

const whatIsSigned = (row: ClearanceRow, decision: Decision['decision']): Decision => ({
  clearanceId: row.id,
  requestHash: hashRequest(row.request as object),
  maxMicros: row.maxMicros.toString(),
  decision,
});

/** `signature` is kept as the evidence of who decided. */
async function apply(deps: Deps, row: ClearanceRow, decision: Decision['decision'], signature: string): Promise<ClearanceView> {
  // One conditional update, so only one decision can ever take a pending clearance.
  const [taken] = await deps.db.update(intentClearances)
    .set({
      status: decision === 'APPROVE' ? 'PROCESSING' : 'REJECTED',
      decisionSignature: signature,
    })
    .where(and(
      eq(intentClearances.id, row.id),
      eq(intentClearances.status, 'PENDING_APPROVAL'),
      gt(intentClearances.expiresAt, clock(deps)),
    ))
    .returning();
  if (!taken) throw new HttpError(409, 'already decided or expired');
  if (decision === 'REJECT') return view(deps, taken, false);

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
