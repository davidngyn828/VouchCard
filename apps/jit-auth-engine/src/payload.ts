import { containsCardNumber } from '@vouchcard/unlock-store';
import { z } from 'zod';

export const authSchema = z.strictObject({
  type: z.literal('authorization.request'),
  transaction_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine((s) => !containsCardNumber(s)),
  card_token: z.string().regex(/^tok_[0-9a-f]{64}$/),
  amount_cents: z.number().int().positive().max(100_000_000_000),
  currency: z.literal('USD'),
  merchant: z.strictObject({
    descriptor: z.string().min(1).max(100).refine((s) => !containsCardNumber(s)),
    mcc: z.string().regex(/^\d{4}$/),
  }),
});

export type AuthPayload = z.infer<typeof authSchema>;

export const toMicros = (cents: number): bigint => BigInt(cents) * 10_000n;
