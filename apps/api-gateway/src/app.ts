import { describeIssues, signedJsonApp } from '@vouchcard/request-auth';
import { passkeyProofSchema } from '@vouchcard/mandate-dsl';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { forwardDecision } from './approvals';
import { HttpError, type GatewayDeps } from './context';
import { decisionSchema } from './decision';
import { evidence } from './evidence';
import { ledgerHistory, listLedger } from './ledger';
import { scrub } from './scrub';
import { MAX_STREAMS, snapshot, stream, type Streams } from './stream';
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

  app.addHook('onSend', async (_request, _reply, payload) => (typeof payload === 'string' ? scrub(payload) : payload));
  const streams: Streams = new Map();
  app.addHook('preClose', async () => {
    for (const stop of streams.keys()) stop();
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
  app.get<{ Querystring: { before?: string } }>('/v1/ledger', async (request) =>
    listLedger(deps, await session(request), request.query.before));
  const window = z.strictObject({ days: z.enum(['30', '90']).default('30') });
  app.get('/v1/ledger/history', async (request) => {
    const actor = await session(request);
    return ledgerHistory(deps, actor, Number(parse(window, request.query).days));
  });
  app.get<{ Params: { id: string }; Querystring: { download?: string } }>('/v1/evidence/:id', async (request, reply) => {
    const found = await evidence(deps, await session(request), request.params.id);
    if (request.query.download) {
      reply.header('content-disposition', `attachment; filename="vouchcard-evidence-${found.clearanceId}.json"`);
    }
    return found;
  });
  app.get('/v1/activity', async (request) => snapshot(deps, await session(request)));
  app.get('/v1/activity/stream', async (request, reply) => {
    const { credentialId } = await session(request);
    if ([...streams.values()].filter((id) => id === credentialId).length >= MAX_STREAMS) {
      throw new HttpError(429, 'too many open activity pages');
    }
    reply.hijack();
    stream(deps, request, reply.raw, streams, credentialId);
  });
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
