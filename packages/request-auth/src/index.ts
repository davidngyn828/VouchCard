import { agentIdentities, principalKeys, type Db } from '@vouchcard/db';
import { verifyRequest } from '@vouchcard/mandate-dsl';
import { and, eq } from 'drizzle-orm';
import { safeError } from '@vouchcard/unlock-store';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

/** A Fastify app that keeps the bytes signatures cover and never leaks or logs an error's detail. */
export function signedJsonApp(): FastifyInstance {
  const app = Fastify({ bodyLimit: 256 * 1024 });

  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    request.rawBody = body as string;
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new HttpError(400, 'invalid JSON'));
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) console.error('request failed:', safeError(error));
    reply.status(status).send({ error: status >= 500 ? 'internal error' : (error as Error).message });
  });

  return app;
}

/** Every reason zod rejected a body, by path: the values are never echoed back. */
export const describeIssues = (issues: { path: PropertyKey[]; code?: string; message: string }[]): string =>
  issues.map((i) => `${i.path.map(String).join('.')}: ${i.code === 'unrecognized_keys' ? 'unknown field' : i.message}`).join('; ');

export type Actor =
  | { kind: 'agent'; orgId: string; agentId: string; did: string }
  | { kind: 'principal'; orgId: string; principalId: string; publicKey: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every failure is the same 401, so a caller cannot probe for agents or organizations. */
export async function authenticate(deps: { db: Db; now?: () => Date }, request: FastifyRequest): Promise<Actor> {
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
      deps.now?.() ?? new Date(),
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
