import { randomBytes } from 'node:crypto';
import { passkeys, principalKeys, registrationCodes } from '@vouchcard/db';
import {
  checkRegistration, passkeyProofSchema, registerBytes, removalBytes, signinBytes, verifyPasskey, type PasskeyProof,
} from '@vouchcard/mandate-dsl';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { sha256 } from './codes';
import { clock, HttpError, rpId, type GatewayDeps } from './context';
import { createSession, type Session } from './session';

const NONCE_TTL_SECONDS = 120;
const base64url = z.string().min(1).max(4096).regex(/^[A-Za-z0-9_-]+$/);

export const codeBody = z.strictObject({ code: z.string().min(1).max(100) });
export const registerBody = z.strictObject({
  code: z.string().min(1).max(100),
  nonce: base64url,
  name: z.string().trim().min(1).max(60),
  credentialId: base64url,
  publicKey: base64url,
  clientDataJSON: base64url,
  authenticatorData: base64url,
});
export const signInBody = z.strictObject({ nonce: base64url, passkey: passkeyProofSchema });

const refused = () => new HttpError(401, 'unauthorized');

/** A random value the browser wraps in its own domain before signing. Usable once. */
async function newNonce(deps: GatewayDeps, purpose: 'signin' | 'register', value: string): Promise<string> {
  const nonce = randomBytes(32).toString('base64url');
  await deps.redis.set(`${purpose}:${nonce}`, value, 'EX', NONCE_TTL_SECONDS);
  return nonce;
}

const liveCode = (deps: GatewayDeps, codeHash: string) =>
  and(eq(registrationCodes.codeHash, codeHash), isNull(registrationCodes.usedAt), gt(registrationCodes.expiresAt, clock(deps)));

export async function registerOptions(deps: GatewayDeps, { code }: z.infer<typeof codeBody>) {
  const [found] = await deps.db.select({ principalId: principalKeys.principalId }).from(registrationCodes)
    .innerJoin(principalKeys, eq(registrationCodes.principalKeyId, principalKeys.id))
    .where(liveCode(deps, sha256(code)));
  if (!found) throw refused();
  return { nonce: await newNonce(deps, 'register', sha256(code)), rpId: rpId(deps), principalId: found.principalId };
}

export async function register(deps: GatewayDeps, input: z.infer<typeof registerBody>) {
  const codeHash = sha256(input.code);
  if ((await deps.redis.getdel(`register:${input.nonce}`)) !== codeHash) throw refused();
  const checked = checkRegistration(input, { bytes: registerBytes(input.nonce), rpId: rpId(deps), origin: deps.origin });
  if (!checked) throw new HttpError(400, 'the passkey did not answer this registration');

  await deps.db.transaction(async (tx) => {
    const [code] = await tx.update(registrationCodes).set({ usedAt: clock(deps) })
      .where(liveCode(deps, codeHash)).returning();
    if (!code) throw refused();
    const added = await tx.insert(passkeys).values({
      orgId: code.orgId, principalKeyId: code.principalKeyId, credentialId: input.credentialId,
      publicKey: checked.publicKeyPem, rpId: rpId(deps), origin: deps.origin, name: input.name,
    }).onConflictDoNothing().returning({ id: passkeys.id });
    // Removed rows stay, so a removed credential can never come back.
    if (added.length === 0) throw new HttpError(400, 'this passkey is already registered');
  });
  return { ok: true };
}

export async function signInOptions(deps: GatewayDeps) {
  return { nonce: await newNonce(deps, 'signin', '1'), rpId: rpId(deps) };
}

/** Returns the session cookie. */
export async function signIn(deps: GatewayDeps, input: z.infer<typeof signInBody>): Promise<string> {
  if (!(await deps.redis.getdel(`signin:${input.nonce}`))) throw refused();
  const [found] = await deps.db
    .select({ passkey: passkeys, principalId: principalKeys.principalId }).from(passkeys)
    .innerJoin(principalKeys, eq(passkeys.principalKeyId, principalKeys.id))
    .where(and(eq(passkeys.credentialId, input.passkey.credentialId), isNull(passkeys.removedAt)));
  if (!found || !verifyPasskey(signinBytes(input.nonce), input.passkey, keyOf(found.passkey))) throw refused();
  return createSession(deps, {
    orgId: found.passkey.orgId, principalId: found.principalId,
    principalKeyId: found.passkey.principalKeyId, credentialId: found.passkey.credentialId,
  });
}

const keyOf = (row: typeof passkeys.$inferSelect) =>
  ({ credentialId: row.credentialId, publicKeyPem: row.publicKey, rpId: row.rpId, origin: row.origin });

const mine = (session: Session) =>
  and(eq(passkeys.principalKeyId, session.principalKeyId), isNull(passkeys.removedAt));

/** Every change is signed afresh: true only if one of the principal's own passkeys signed exactly these bytes. */
export async function signedByMe(deps: GatewayDeps, session: Session, proof: PasskeyProof, bytes: Uint8Array): Promise<boolean> {
  const [row] = await deps.db.select().from(passkeys)
    .where(and(mine(session), eq(passkeys.credentialId, proof.credentialId)));
  return !!row && verifyPasskey(bytes, proof, keyOf(row));
}

export async function listPasskeys(deps: GatewayDeps, session: Session) {
  const rows = await deps.db.select().from(passkeys).where(mine(session)).orderBy(asc(passkeys.createdAt));
  return rows.map((row) => ({
    credentialId: row.credentialId, name: row.name, createdAt: row.createdAt.toISOString(),
    current: row.credentialId === session.credentialId,
  }));
}

export async function removePasskey(deps: GatewayDeps, session: Session, target: string, proof: PasskeyProof) {
  await deps.db.transaction(async (tx) => {
    // Locked in one order, so two removals cannot both see another passkey left.
    const live = await tx.select().from(passkeys).where(mine(session)).orderBy(asc(passkeys.id)).for('update');
    const signer = live.find((row) => row.credentialId === proof.credentialId);
    if (!signer || !verifyPasskey(removalBytes(target), proof, keyOf(signer))) {
      throw new HttpError(400, 'the signature was not accepted');
    }
    if (!live.some((row) => row.credentialId === target)) throw new HttpError(404, 'not found');
    if (live.length === 1) throw new HttpError(409, 'the last passkey cannot be removed');
    await tx.update(passkeys).set({ removedAt: clock(deps) })
      .where(and(mine(session), eq(passkeys.credentialId, target)));
  });
  return { ok: true };
}
