import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { signWebhook } from '@vouchcard/rail-adapters';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { cardVault } from './cards';

export type { Card } from './cards';

export type Options = {
  authUrl: string; eventsUrl: string; webhookSecret: string; revealSecret: string; cvc?: () => string; fetch?: typeof fetch;
  /** How long to wait before each further try at delivering a capture or reversal. */
  retryMs?: number[];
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
const RETRY_MS = [100, 500, 2_000, 10_000, 30_000];
/** How long a shop's charge waits for the capture to get through. */
const CAPTURE_WAIT_MS = 1_000;
const AUTH_ATTEMPTS = 3;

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

  const webhook = (url: string, body: object, timeoutMs = 5000) => {
    const raw = JSON.stringify(body);
    const timestamp = new Date().toISOString();
    return send(url, {
      method: 'POST', body: raw, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/json', 'x-timestamp': timestamp,
        'x-signature': signWebhook(options.webhookSecret, timestamp, raw),
      },
    });
  };

  /** Pauses that closing the simulator cuts short. */
  const pauses = new Set<() => void>();
  let closed = false;
  app.addHook('onClose', async () => {
    closed = true;
    for (const wake of pauses) wake();
  });
  const pause = (ms: number) => new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pauses.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    pauses.add(done);
  });

  /** A capture or reversal: the same event is sent again, further apart each time, until it gets through. */
  async function deliver(body: object): Promise<void> {
    const retryMs = options.retryMs ?? RETRY_MS;
    for (let attempt = 0; !closed; attempt++) {
      try {
        if ((await webhook(`${options.eventsUrl}/webhooks/issuer/events`, body)).ok) return;
      } catch {
        /* tried again below */
      }
      if (attempt >= retryMs.length) return console.error('an event could not be delivered');
      await pause(retryMs[attempt]!);
    }
  }

  /** The decision for one transaction. Asking again is safe: the webhook gives the same answer. */
  async function decide(body: object): Promise<Answer | undefined> {
    for (let attempt = 1; attempt <= AUTH_ATTEMPTS && !closed; attempt++) {
      try {
        const response = await webhook(`${options.authUrl}/webhooks/issuer/auth`, body, 2000);
        if (response.ok) return (await response.json()) as Answer;
      } catch {
        /* asked again below */
      }
      if (attempt < AUTH_ATTEMPTS) await pause(100 * attempt);
    }
    return undefined;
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
    const answer = await decide({
      type: 'authorization.request', transaction_id: transactionId, card_token: cardToken,
      amount_cents: amountCents, currency: 'USD', merchant,
    });
    const event = { event_id: `ev_${randomUUID()}`, card_token: cardToken, authorization_id: transactionId };
    if (!answer) {
      // It may have been approved without our hearing of it, so take it back.
      void deliver({ type: 'reversal', ...event });
      return declined('ISSUER_UNAVAILABLE');
    }
    if (answer.result === 'APPROVED') {
      // The approval stands however long the capture takes.
      await Promise.race([deliver({ type: 'capture', ...event, amount_cents: amountCents }), pause(CAPTURE_WAIT_MS)]);
    }
    return answer;
  });

  return app;
}
