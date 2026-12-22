import { createHash, randomBytes } from 'node:crypto';
import { principalKeys, registrationCodes, type Db } from '@vouchcard/db';
import { and, eq } from 'drizzle-orm';

const CODE_TTL_MS = 600_000;

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** A one-time code that lets this principal register a passkey. Shown once; only its hash is kept. */
export async function issueCode(db: Db, who: { orgId: string; principalId: string }, now: Date): Promise<string> {
  const [key] = await db.select({ id: principalKeys.id }).from(principalKeys)
    .where(and(eq(principalKeys.orgId, who.orgId), eq(principalKeys.principalId, who.principalId)));
  if (!key) throw new Error('no such principal in this organization');
  const code = randomBytes(16).toString('base64url');
  await db.insert(registrationCodes).values({
    codeHash: sha256(code), orgId: who.orgId, principalKeyId: key.id, expiresAt: new Date(now.getTime() + CODE_TTL_MS),
  });
  return code;
}
