import { z } from 'zod';

export type CartLine = { description: string; sku?: string; quantity: number; unitPrice: string };
export type VerifyInput = { objective: string; merchant: { name: string; url: string }; cart: CartLine[]; tax: string; shipping: string; total: string };

export const verdictSchema = z.strictObject({
  verdict: z.enum(['MATCH', 'MISMATCH', 'UNSURE']),
  flags: z.array(z.string()),
  reason: z.string(),
});
export type Verdict = z.infer<typeof verdictSchema>;

export interface Verifier {
  verify(input: VerifyInput, signal: AbortSignal): Promise<Verdict>;
}
