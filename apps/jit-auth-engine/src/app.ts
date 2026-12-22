import { virtualCards } from '@vouchcard/db';
import { simulatedIssuer, type Authorization } from '@vouchcard/rail-adapters';
import { safeError } from '@vouchcard/unlock-store';
import { eq } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { authorize, declined, type Answer, type Deps } from './authorize';

export type { Deps };

/** After the answer is on its way, and on the recorder's own connection. A card that is not ours is not timed. */
function time(deps: Deps, payload: Authorization, answer: Answer, started: number): void {
  const ms = Math.round(performance.now() - started);
  deps.timings?.(async (db) => {
    const [card] = await db.select({ orgId: virtualCards.orgId, clearanceId: virtualCards.clearanceId })
      .from(virtualCards).where(eq(virtualCards.token, payload.cardToken));
    return card && {
      ...card, kind: 'AUTHORIZATION', ref: payload.transactionId, ms,
      outcome: answer.reasons.includes('TIMEOUT') ? 'TIMED_OUT' : 'ANSWERED',
    };
  });
}

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({ bodyLimit: 16 * 1024 });

  // Signatures cover the bytes as sent; parsing waits until they are verified.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));

  app.post('/webhooks/issuer/auth', async (request, reply) => {
    const started = performance.now();
    const raw = typeof request.body === 'string' ? request.body : '';
    if (!simulatedIssuer.verify(request.headers, raw, deps.secret, deps.now?.() ?? new Date())) {
      return reply.status(401).send({ error: 'unauthorized' });
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return declined('INVALID_REQUEST');
    }
    const parsed = simulatedIssuer.parseAuthorization(body);
    if (!parsed) return declined('INVALID_REQUEST');

    let answer: Answer;
    try {
      answer = await authorize(deps, parsed);
    } catch (error) {
      // Never log the body.
      console.error('authorization failed:', safeError(error));
      answer = declined('INTERNAL_ERROR');
    }
    time(deps, parsed, answer, started);
    return answer;
  });

  return app;
}
