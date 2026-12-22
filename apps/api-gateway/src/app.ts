import { describeIssues, signedJsonApp } from '@vouchcard/request-auth';
import { passkeyProofSchema } from '@vouchcard/mandate-dsl';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { forwardDecision } from './approvals';
import { HttpError, type GatewayDeps } from './context';
import { decisionSchema } from './decision';
import { createBody, createMandate, revokeMandate } from './mandates';
import { listAgents, listApprovals, listMandates, overview } from './reads';
import {
  codeBody, listPasskeys, register, registerBody, registerOptions, removePasskey, signIn, signInBody, signInOptions,
} from './passkeys';
import { endSession, requireSession } from './session';

export { issueCode } from './codes';
export type { GatewayDeps } from './context';

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new HttpError(400, describeIssues(parsed.error.issues));
  return parsed.data;
}

export function buildGateway(deps: GatewayDeps): FastifyInstance {
  const app = signedJsonApp();

  // A page on another site can make the browser send a request, but not forge where it came from.
  app.addHook('onRequest', async (request) => {
    if (request.method !== 'GET' && request.headers.origin !== deps.origin) throw new HttpError(403, 'wrong origin');
  });

  app.post('/v1/register/options', async (request) => registerOptions(deps, parse(codeBody, request.body)));
  app.post('/v1/register', async (request) => register(deps, parse(registerBody, request.body)));
  app.post('/v1/signin/options', async () => signInOptions(deps));
  app.post('/v1/signin', async (request, reply) => {
    reply.header('set-cookie', await signIn(deps, parse(signInBody, request.body)));
    return { ok: true };
  });
  app.post('/v1/signout', async (request, reply) => {
    reply.header('set-cookie', await endSession(deps, request));
    return { ok: true };
  });

  app.get('/v1/me', async (request) => {
    const { orgId, principalId } = await requireSession(deps, request);
    return { orgId, principalId };
  });
  app.get('/v1/passkeys', async (request) => listPasskeys(deps, await requireSession(deps, request)));
  const removal = z.strictObject({ passkey: passkeyProofSchema });
  app.post<{ Params: { credentialId: string } }>('/v1/passkeys/:credentialId/remove', async (request) => {
    const session = await requireSession(deps, request);
    return removePasskey(deps, session, request.params.credentialId, parse(removal, request.body).passkey);
  });

  const session = (request: Parameters<typeof requireSession>[1]) => requireSession(deps, request);
  app.get('/v1/overview', async (request) => overview(deps, await session(request)));
  app.get('/v1/agents', async (request) => listAgents(deps, await session(request)));
  app.get('/v1/approvals', async (request) => listApprovals(deps, await session(request)));
  app.post<{ Params: { id: string } }>('/v1/approvals/:id', async (request, reply) => {
    await session(request);
    const { status, body } = await forwardDecision(deps, request.params.id, parse(decisionSchema, request.body));
    return reply.status(status).send(body);
  });
  app.get('/v1/mandates', async (request) => listMandates(deps, await session(request)));
  app.post('/v1/mandates', async (request) => createMandate(deps, await session(request), parse(createBody, request.body)));
  app.post<{ Params: { id: string } }>('/v1/mandates/:id/revoke', async (request) => {
    const actor = await session(request);
    return revokeMandate(deps, actor, request.params.id, parse(removal, request.body).passkey);
  });

  return app;
}
