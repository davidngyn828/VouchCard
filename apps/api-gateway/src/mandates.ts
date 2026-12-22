import { InvalidRequestError, NotFoundError } from '@vouchcard/ledger-service';
import { mandateSchema, passkeyProofSchema, revocationBytes, type PasskeyProof } from '@vouchcard/mandate-dsl';
import { z } from 'zod';
import { HttpError, type GatewayDeps } from './context';
import { signedByMe } from './passkeys';
import type { Session } from './session';

export const createBody = z.strictObject({ mandate: mandateSchema, passkey: passkeyProofSchema });

/** The ledger's refusals carry no status of their own. */
async function answer<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof InvalidRequestError) throw new HttpError(400, error.message);
    if (error instanceof NotFoundError) throw new HttpError(404, 'not found');
    throw error;
  }
}

/** The ledger checks the signature: any live passkey of the principal the mandate names. */
export async function createMandate(deps: GatewayDeps, session: Session, signed: z.infer<typeof createBody>) {
  if (signed.mandate.principal_id !== session.principalId) throw new HttpError(400, 'the mandate names another principal');
  return answer(deps.ledger.registerMandate({ orgId: session.orgId, signed }));
}

export async function revokeMandate(deps: GatewayDeps, session: Session, mandateId: string, proof: PasskeyProof) {
  if (!(await signedByMe(deps, session, proof, revocationBytes(mandateId)))) {
    throw new HttpError(400, 'the signature was not accepted');
  }
  const { orgId, principalId } = session;
  await answer(deps.ledger.revokeMandate({ orgId, mandateId, principalId }));
  return { ok: true };
}
