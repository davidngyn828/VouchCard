import { randomBytes } from 'node:crypto';
import { passkeys, principalKeys } from '@vouchcard/db';
import { and, eq, isNull } from 'drizzle-orm';
import { sha256 } from './codes';
import { HttpError, type GatewayDeps, type Request } from './context';

const COOKIE = 'vouch_session';
const TTL_SECONDS = 1800;

export type Session = { orgId: string; principalId: string; principalKeyId: string; credentialId: string };

const key = (token: string) => `session:${sha256(token)}`;

const cookie = (deps: GatewayDeps, value: string, maxAge: number) =>
  `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${deps.origin.startsWith('https:') ? '; Secure' : ''}`;

const token = (request: Request) =>
  request.headers.cookie?.split(';').map((part) => part.trim().split('='))
    .find(([name]) => name === COOKIE)?.[1];

export async function createSession(deps: GatewayDeps, session: Session): Promise<string> {
  const value = randomBytes(32).toString('base64url');
  await deps.redis.set(key(value), JSON.stringify(session), 'EX', TTL_SECONDS);
  return cookie(deps, value, TTL_SECONDS);
}

export async function endSession(deps: GatewayDeps, request: Request): Promise<string> {
  const value = token(request);
  if (value) await deps.redis.del(key(value));
  return cookie(deps, '', 0);
}

/** Who is reading. A removed passkey's sessions end with it. */
export async function requireSession(deps: GatewayDeps, request: Request): Promise<Session> {
  const value = token(request);
  const stored = value ? await deps.redis.get(key(value)) : null;
  if (!stored) throw new HttpError(401, 'unauthorized');
  const session = JSON.parse(stored) as Session;
  const [live] = await deps.db.select({ id: passkeys.id }).from(passkeys)
    .innerJoin(principalKeys, eq(passkeys.principalKeyId, principalKeys.id))
    .where(and(eq(passkeys.credentialId, session.credentialId), isNull(passkeys.removedAt)));
  if (!live) throw new HttpError(401, 'unauthorized');
  return session;
}
