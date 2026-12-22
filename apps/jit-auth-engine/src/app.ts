import { safeError } from '@vouchcard/unlock-store';
import Fastify, { type FastifyInstance } from 'fastify';
import { authorize, declined, type Deps } from './authorize';
import { verifyWebhook } from './hmac';
import { authSchema } from './payload';

export type { Deps };

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({ bodyLimit: 16 * 1024 });

  // Signatures cover the bytes as sent; parsing waits until they are verified.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));

  app.post('/webhooks/issuer/auth', async (request, reply) => {
    const raw = typeof request.body === 'string' ? request.body : '';
    const timestamp = String(request.headers['x-timestamp'] ?? '');
    const signature = String(request.headers['x-signature'] ?? '');
    if (!verifyWebhook(deps.secret, timestamp, raw, signature, deps.now?.() ?? new Date())) {
      return reply.status(401).send({ error: 'unauthorized' });
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return declined('INVALID_REQUEST');
    }
    const parsed = authSchema.safeParse(body);
    if (!parsed.success) return declined('INVALID_REQUEST');

    try {
      return await authorize(deps, parsed.data);
    } catch (error) {
      // Never log the body.
      console.error('authorization failed:', safeError(error));
      return declined('INTERNAL_ERROR');
    }
  });

  return app;
}
