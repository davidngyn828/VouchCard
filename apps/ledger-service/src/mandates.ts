import { agentIdentities, mandates, passkeys, principalKeys } from '@vouchcard/db';
import { signedMandateSchema, verifyMandate, type PasskeyKey, type PasskeyProof } from '@vouchcard/mandate-dsl';
import { and, eq, isNull } from 'drizzle-orm';
import { lockCreditLine } from './core';
import { InvalidRequestError, NotFoundError } from './errors';
import type { Ctx, Tx } from './types';

export async function findMandate(tx: Tx, orgId: string, mandateId: string) {
  const [row] = await tx.select().from(mandates).where(and(eq(mandates.id, mandateId), eq(mandates.orgId, orgId)));
  return row;
}

type PrincipalKey = typeof principalKeys.$inferSelect;

/**
 * What a signed mandate is checked against: the principal's Ed25519 key, or the passkey it names if that
 * is theirs. A removed passkey still counts when spending, never for a new mandate. An unknown passkey
 * leaves the Ed25519 key, which verifies no passkey signature.
 */
export async function signerFor(tx: Tx, key: PrincipalKey, signed: object, use: 'register' | 'spend'): Promise<string | PasskeyKey> {
  if (!('passkey' in signed)) return key.publicKey;
  const { credentialId } = signed.passkey as PasskeyProof;
  const [passkey] = await tx.select().from(passkeys)
    .where(and(eq(passkeys.principalKeyId, key.id), eq(passkeys.credentialId, credentialId)));
  if (!passkey || (use === 'register' && passkey.removedAt)) return key.publicKey;
  return { credentialId, publicKeyPem: passkey.publicKey, rpId: passkey.rpId, origin: passkey.origin };
}

export async function registerMandate(ctx: Ctx, input: { orgId: string; signed: unknown }): Promise<{ mandateId: string }> {
  const parsed = signedMandateSchema.safeParse(input.signed);
  if (!parsed.success) throw new InvalidRequestError('malformed mandate');
  const { mandate } = parsed.data;
  const { orgId } = input;

  return ctx.db.transaction(async (tx) => {
    await lockCreditLine(tx, orgId);
    const [key] = await tx.select().from(principalKeys)
      .where(and(eq(principalKeys.orgId, orgId), eq(principalKeys.principalId, mandate.principal_id)));
    if (!key) throw new InvalidRequestError('unknown principal');
    if (!verifyMandate(parsed.data, await signerFor(tx, key, parsed.data, 'register'))) throw new InvalidRequestError('bad signature');
    const [agent] = await tx.select().from(agentIdentities)
      .where(and(eq(agentIdentities.orgId, orgId), eq(agentIdentities.did, mandate.agent_did)));
    if (!agent) throw new InvalidRequestError('unknown agent');
    let chainId = mandate.mandate_id;
    if (mandate.supersedes) {
      const old = await findMandate(tx, orgId, mandate.supersedes);
      const now = ctx.now();
      if (!old || old.agentId !== agent.id || old.principalKeyId !== key.id || old.revokedAt || old.expiresAt <= now) {
        throw new InvalidRequestError('only a live mandate of the same agent and principal can be superseded');
      }
      await tx.update(mandates).set({ revokedAt: now }).where(eq(mandates.id, old.id));
      chainId = old.chainId;
    }

    // Ids are unique across organizations. Let the insert decide, so a race reads the same as a repeat.
    const inserted = await tx.insert(mandates).values({
      id: mandate.mandate_id,
      orgId,
      agentId: agent.id,
      principalKeyId: key.id,
      document: parsed.data,
      chainId,
      supersedesId: mandate.supersedes,
      expiresAt: new Date(mandate.expires_at),
    }).onConflictDoNothing().returning({ id: mandates.id });
    if (inserted.length === 0) throw new InvalidRequestError('mandate_id already registered');
    return { mandateId: mandate.mandate_id };
  });
}

/** With `principalId`, only that principal's mandate: anyone else's is not found. */
export async function revokeMandate(ctx: Ctx, input: { orgId: string; mandateId: string; principalId?: string }): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await lockCreditLine(tx, input.orgId);
    const mandate = await findMandate(tx, input.orgId, input.mandateId);
    if (!mandate) throw new NotFoundError('mandate');
    if (input.principalId) {
      const [key] = await tx.select().from(principalKeys).where(eq(principalKeys.id, mandate.principalKeyId));
      if (key?.principalId !== input.principalId) throw new NotFoundError('mandate');
    }
    // Keep the first revocation time.
    await tx.update(mandates).set({ revokedAt: ctx.now() })
      .where(and(eq(mandates.id, input.mandateId), isNull(mandates.revokedAt)));
  });
}
