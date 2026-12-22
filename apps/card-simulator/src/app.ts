import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { signWebhook } from '@vouchcard/rail-adapters';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { cardVault } from './cards';

export type { Card } from './cards';

export type Options = {
  authUrl: string; eventsUrl: string; webhookSecret: string; revealSecret: string; cvc?: () => string; fetch?: typeof fetch;
};

const token = z.string().regex(/^tok_[0-9a-f]{64}$/);
const sale = {
  amountCents: z.number().int().positive().max(100_000_000_000),
  merchant: z.strictObject({ descriptor: z.string().min(1).max(100), mcc: z.string().regex(/^\d{4}$/) }),
};
const charge = z.union([
  z.strictObject({ card: z.strictObject({ number: z.string(), expiry: z.string(), cvc: z.string() }), ...sale }),
  z.strictObject({ cardToken: token, ...sale }),
]);

type Answer = { result: 'APPROVED' | 'DECLINED'; reasons: string[] };
const declined = (reason: string): Answer => ({ result: 'DECLINED', reasons: [reason] });

const digest = (text: string) => createHash('sha256').update(text).digest();
const CAPTURE_ATTEMPTS = 3;

/** Stands in for the card issuer and the network: issues test cards and drives the real webhooks. */
export function buildSimulator(options: Options): FastifyInstance {
  const vault = cardVault(options.cvc);
  const send = options.fetch ?? fetch;
  const app = Fastify({ bodyLimit: 16 * 1024 });
  // A request can carry a card number: errors are fixed words, and nothing is logged.
  app.setErrorHandler((error, _request, reply) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    reply.status(status).send({ error: status >= 500 ? 'internal error' : 'invalid request' });
  });

  const webhook = (url: string, body: object) => {
    const raw = JSON.stringify(body);
    const timestamp = new Date().toISOString();
    return send(url, {
      method: 'POST', body: raw, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: {
        'content-type': 'application/json', 'x-timestamp': timestamp,
        'x-signature': signWebhook(options.webhookSecret, timestamp, raw),
      },
    });
  };

  /** The approval stands whether or not the capture gets through; the same event is sent again if not. */
  async function capture(body: object): Promise<void> {
    for (let attempt = 1; attempt <= CAPTURE_ATTEMPTS; attempt++) {
      try {
        if ((await webhook(`${options.eventsUrl}/webhooks/issuer/events`, body)).ok) return;
      } catch {
        /* tried again below */
      }
      if (attempt < CAPTURE_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
    console.error('a capture could not be delivered');
  }

  app.post('/cards', async (request, reply) => {
    const given = String(request.headers.authorization ?? '');
    if (!timingSafeEqual(digest(given), digest(`Bearer ${options.revealSecret}`))) {
      return reply.status(401).send({ error: 'unauthorized' });
    }
    const parsed = z.strictObject({ cardToken: token }).safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'invalid request' });
    return vault.issue(parsed.data.cardToken);
  });

  app.post('/charges', async (request, reply): Promise<Answer | undefined> => {
    const parsed = charge.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'invalid request' });
    const { amountCents, merchant } = parsed.data;
    const cardToken = 'card' in parsed.data ? vault.tokenFor(parsed.data.card) : parsed.data.cardToken;
    if (!cardToken) return declined('UNKNOWN_CARD');

    const transactionId = `tx_${randomUUID()}`;
    let answer: Answer;
    try {
      const response = await webhook(`${options.authUrl}/webhooks/issuer/auth`, {
        type: 'authorization.request', transaction_id: transactionId, card_token: cardToken,
        amount_cents: amountCents, currency: 'USD', merchant,
      });
      if (!response.ok) return declined('ISSUER_UNAVAILABLE');
      answer = (await response.json()) as Answer;
    } catch {
      return declined('ISSUER_UNAVAILABLE');
    }
    if (answer.result === 'APPROVED') {
      await capture({
        type: 'capture', event_id: `ev_${randomUUID()}`, card_token: cardToken,
        amount_cents: amountCents, authorization_id: transactionId,
      });
    }
    return answer;
  });

  return app;
}
