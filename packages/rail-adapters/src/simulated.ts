import { containsCardNumber } from '@vouchcard/unlock-store';
import { z } from 'zod';
import { verifyWebhook } from './hmac';
import type { IssuerAdapter } from './types';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine((s) => !containsCardNumber(s));
const token = z.string().regex(/^tok_[0-9a-f]{64}$/);
const cents = z.number().int().positive().max(100_000_000_000);

const authorization = z.strictObject({
  type: z.literal('authorization.request'),
  transaction_id: id,
  card_token: token,
  amount_cents: cents,
  currency: z.literal('USD'),
  merchant: z.strictObject({
    descriptor: z.string().min(1).max(100).refine((s) => !containsCardNumber(s)),
    mcc: z.string().regex(/^\d{4}$/),
  }),
});

const common = { event_id: id, card_token: token };
const event = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('capture'), ...common, amount_cents: cents, authorization_id: id, final: z.boolean().optional() }),
  z.strictObject({ type: z.literal('reversal'), ...common, amount_cents: cents.optional(), authorization_id: id }),
  z.strictObject({ type: z.literal('refund'), ...common, amount_cents: cents, authorization_id: id.optional() }),
]);

const toMicros = (value: number): bigint => BigInt(value) * 10_000n;

export const simulatedIssuer: IssuerAdapter = {
  provider: 'simulated',

  verify(headers, rawBody, secret, now) {
    return verifyWebhook(secret, String(headers['x-timestamp'] ?? ''), rawBody, String(headers['x-signature'] ?? ''), now);
  },

  parseAuthorization(body) {
    const parsed = authorization.safeParse(body);
    if (!parsed.success) return undefined;
    const p = parsed.data;
    return {
      transactionId: p.transaction_id, cardToken: p.card_token, amountMicros: toMicros(p.amount_cents),
      currency: p.currency, descriptor: p.merchant.descriptor, mcc: p.merchant.mcc, raw: p,
    };
  },

  parseEvent(body) {
    const parsed = event.safeParse(body);
    if (!parsed.success) return undefined;
    const p = parsed.data;
    return {
      eventId: p.event_id,
      type: p.type,
      cardToken: p.card_token,
      ...(p.amount_cents === undefined ? {} : { amountMicros: toMicros(p.amount_cents) }),
      ...(p.authorization_id === undefined ? {} : { authorizationId: p.authorization_id }),
      final: p.type === 'capture' ? (p.final ?? true) : true,
      raw: p,
    };
  },
};
