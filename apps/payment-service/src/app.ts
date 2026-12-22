import { authenticate, describeIssues, HttpError, signedJsonApp } from '@vouchcard/request-auth';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pay, type Deps } from './pay';

export { pay, type Deps } from './pay';

const paymentSchema = z.strictObject({
  idempotencyKey: z.string().min(1).max(128),
  mandateId: z.uuid(),
  paymentRequired: z.string().min(1),
});

export function buildApp(deps: Deps): FastifyInstance {
  const app = signedJsonApp();

  app.post('/v1/payments', async (request) => {
    const actor = await authenticate(deps, request);
    if (actor.kind !== 'agent') throw new HttpError(401, 'unauthorized');
    const parsed = paymentSchema.safeParse(request.body);
    if (!parsed.success) throw new HttpError(400, describeIssues(parsed.error.issues));
    return pay(deps, actor, parsed.data);
  });

  return app;
}
