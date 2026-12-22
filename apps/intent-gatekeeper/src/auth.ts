import { agentIdentities, principalKeys } from '@vouchcard/db';
import { verifyRequest } from '@vouchcard/mandate-dsl';
import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { clock, HttpError, type Deps } from './context';

export type Actor =
  | { kind: 'agent'; orgId: string; agentId: string; did: string }
  | { kind: 'principal'; orgId: string; principalId: string; publicKey: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every failure is the same 401, so a caller cannot probe for agents or organizations. */
export async function authenticate(deps: Deps, request: FastifyRequest): Promise<Actor> {
  const refuse = () => new HttpError(401, 'unauthorized');
  const header = (name: string) => {
    const value = request.headers[name];
    return typeof value === 'string' ? value : undefined;
  };
  const orgId = header('x-org-id');
  const did = header('x-agent-did');
  const principalId = header('x-principal-id');
  const timestamp = header('x-timestamp');
  const signature = header('x-signature');
  if (!orgId || !UUID.test(orgId) || !timestamp || !signature || Boolean(did) === Boolean(principalId)) throw refuse();

  const verify = (actorId: string, publicKey: string) =>
    verifyRequest(
      { orgId, actorId, method: request.method, path: request.url, timestamp, body: request.rawBody ?? '' },
      signature,
      publicKey,
      clock(deps),
    );

  if (did) {
    const [agent] = await deps.db.select().from(agentIdentities)
      .where(and(eq(agentIdentities.orgId, orgId), eq(agentIdentities.did, did)));
    if (!agent?.publicKey || !verify(did, agent.publicKey)) throw refuse();
    return { kind: 'agent', orgId, agentId: agent.id, did };
  }
  if (!UUID.test(principalId!)) throw refuse();
  const [key] = await deps.db.select().from(principalKeys)
    .where(and(eq(principalKeys.orgId, orgId), eq(principalKeys.principalId, principalId!)));
  if (!key || !verify(principalId!, key.publicKey)) throw refuse();
  return { kind: 'principal', orgId, principalId: principalId!, publicKey: key.publicKey };
}
