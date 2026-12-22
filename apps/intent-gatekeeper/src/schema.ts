import { MAX_MICROS, parseMicros } from '@vouchcard/mandate-dsl';
import { containsCardNumber, isAcceptableMerchant } from '@vouchcard/unlock-store';
import { z } from 'zod';

const amount = z.string().refine((s) => {
  try {
    parseMicros(s);
    return true;
  } catch {
    return false;
  }
}, 'must be a whole number of micro-dollars');

const CARD_TOKEN = /tok_[0-9a-f]{64}/i;
const noToken = (s: string) => !CARD_TOKEN.test(s);

/** Free text is stored and shown to people, so it must never carry a card number or a card token. */
const text = (max: number) => z.string().min(1).max(max)
  .refine((s) => !containsCardNumber(s), 'looks like a card number')
  .refine(noToken, 'looks like a card token');

const line = z.strictObject({
  description: text(500),
  sku: text(100).optional(),
  quantity: z.number().int().min(1).max(10_000),
  unitPrice: amount,
});

export const maxCharge = (total: bigint): bigint => total + (total * 3n) / 100n;

/** The largest total whose `maxCharge` is at most `base`. */
export const largestCartTotal = (base: bigint): bigint => (100n * base + 99n) / 103n;

export const clearRequestSchema = z
  .strictObject({
    idempotencyKey: text(128),
    mandateId: z.uuid(),
    merchant: z.strictObject({ name: text(100).refine(isAcceptableMerchant, 'merchant name is too short or generic'), url: text(2000) }),
    mcc: z.string().regex(/^\d{4}$/),
    lines: z.array(line).min(1).max(200),
    tax: amount,
    shipping: amount,
    total: amount,
    currency: z.literal('USD'),
    invoiceHash: z.string().regex(/^[A-Za-z0-9+/=_:-]{1,128}$/).refine((s) => !containsCardNumber(s), 'looks like a card number').refine(noToken, 'looks like a card token').optional(),
    traceId: text(200),
    /** The agent's own words to its principal. Never shown to the verifier. */
    reason: text(500),
  })
  .superRefine((r, ctx) => {
    // Field checks may have failed already; only add up amounts that parse.
    try {
      const sum = r.lines.reduce((s, l) => s + parseMicros(l.unitPrice) * BigInt(l.quantity), 0n)
        + parseMicros(r.tax) + parseMicros(r.shipping);
      const total = parseMicros(r.total);
      if (sum !== total) ctx.addIssue({ code: 'custom', path: ['total'], message: 'lines, tax and shipping do not add up' });
      if (total === 0n || maxCharge(total) > MAX_MICROS) ctx.addIssue({ code: 'custom', path: ['total'], message: 'out of range' });
    } catch {
      /* already reported on the field */
    }
  });

export type ClearRequest = z.infer<typeof clearRequestSchema>;
