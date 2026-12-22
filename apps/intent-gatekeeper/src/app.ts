import { safeError } from '@vouchcard/unlock-store';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate } from './auth';
import { clear } from './clear';
import { HttpError, type Deps } from './context';
import { decide } from './decide';
import { getClearance } from './read';
import { clearRequestSchema } from './schema';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({ bodyLimit: 256 * 1024 });

  // Signatures cover the bytes as sent, so keep them.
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

  app.post('/v1/intents/clear', async (request) => {
    const actor = await authenticate(deps, request);
    if (actor.kind !== 'agent') throw new HttpError(401, 'unauthorized');
    const parsed = clearRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      // Paths and messages only: never echo the values back.
      throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.code === 'unrecognized_keys' ? 'unknown field' : i.message}`).join('; '));
    }
    return clear(deps, actor, parsed.data);
  });

  app.get<{ Params: { id: string } }>('/v1/intents/:id', async (request) =>
    getClearance(deps, await authenticate(deps, request), request.params.id),
  );

  const decision = z.strictObject({ decision: z.enum(['APPROVE', 'REJECT']), signature: z.base64() });
  app.post<{ Params: { id: string } }>('/v1/intents/:id/approve', async (request) => {
    const actor = await authenticate(deps, request);
    if (actor.kind !== 'principal') throw new HttpError(401, 'unauthorized');
    const parsed = decision.safeParse(request.body);
    if (!parsed.success) throw new HttpError(400, 'expected decision and signature');
    return decide(deps, actor, request.params.id, parsed.data);
  });

  return app;
}
