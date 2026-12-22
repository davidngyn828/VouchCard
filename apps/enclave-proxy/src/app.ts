import { authenticate, describeIssues, HttpError, signedJsonApp } from '@vouchcard/request-auth';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { checkout, type ProxyDeps } from './checkout';

export type { ProxyDeps };
export { issuerClient, type Card, type Issuer } from './issuer';
export type { Result } from './records';

const request = z.strictObject({
  clearanceId: z.uuid(),
  checkoutUrl: z.string().max(2000),
  method: z.enum(['autofill', 'token']),
});

export function buildApp(deps: ProxyDeps): FastifyInstance {
  const app = signedJsonApp();

  app.post('/v1/checkouts', async (incoming) => {
    const actor = await authenticate(deps, incoming);
    if (actor.kind !== 'agent') throw new HttpError(401, 'unauthorized');
    const parsed = request.safeParse(incoming.body);
    if (!parsed.success) throw new HttpError(400, describeIssues(parsed.error.issues));
    return checkout(deps, actor, parsed.data);
  });

  return app;
}
