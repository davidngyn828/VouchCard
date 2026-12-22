import { authenticate, describeIssues, signedJsonApp } from '@vouchcard/request-auth';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { clear } from './clear';
import { HttpError, type Deps } from './context';
import { decide } from './decide';
import { getClearance } from './read';
import { clearRequestSchema } from './schema';

export function buildApp(deps: Deps): FastifyInstance {
  const app = signedJsonApp();

  app.post('/v1/intents/clear', async (request) => {
    const actor = await authenticate(deps, request);
    if (actor.kind !== 'agent') throw new HttpError(401, 'unauthorized');
    const parsed = clearRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, describeIssues(parsed.error.issues));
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
