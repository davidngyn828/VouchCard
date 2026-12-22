import { safeError } from '@vouchcard/unlock-store';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Deps } from './apply';
import { EventConflictError } from './errors';
import { recordEvent } from './record';

export type { Deps };
export { recordEvent } from './record';
export { replayEvents } from './replay';

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({ bodyLimit: 16 * 1024 });

  // Signatures cover the bytes as sent; parsing waits until they are verified.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));

  app.post('/webhooks/issuer/events', async (request, reply) => {
    const raw = typeof request.body === 'string' ? request.body : '';
    if (!deps.adapter.verify(request.headers, raw, deps.secret, deps.now?.() ?? new Date())) {
      return reply.status(401).send({ error: 'unauthorized' });
    }
    let event;
    try {
      event = deps.adapter.parseEvent(JSON.parse(raw));
    } catch {
      event = undefined;
    }
    if (!event) return reply.status(400).send({ error: 'invalid event' });

    try {
      return await recordEvent(deps, event);
    } catch (error) {
      if (error instanceof EventConflictError) return reply.status(409).send({ error: error.message });
      // The money has moved: fail loudly so the issuer delivers it again.
      console.error('settlement failed:', event.eventId, safeError(error));
      return reply.status(503).send({ error: 'try again' });
    }
  });

  return app;
}
