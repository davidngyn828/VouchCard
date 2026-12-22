import { z } from 'zod';
import { findAsset } from './assets';

export type Terms = {
  network: string;
  /** Token contract, lowercase. */
  asset: string;
  /** Recipient, lowercase. */
  payTo: string;
  amountMicros: bigint;
  maxTimeoutSeconds: number;
  /** The seller's entry and resource as sent, echoed back in the payment. */
  accepted: object;
  resource?: object;
};

const MAX_HEADER = 16 * 1024;
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const paymentRequired = z.object({
  x402Version: z.literal(2),
  resource: z.record(z.string(), z.unknown()).optional(),
  accepts: z.array(z.record(z.string(), z.unknown())).max(32),
});
const exactEntry = z.object({
  scheme: z.literal('exact'),
  network: z.string(),
  // Atomic units. Fifteen digits is a billion dollars, far past any limit we would sign for.
  amount: z.string().regex(/^[1-9]\d{0,14}$/),
  asset: address,
  payTo: address,
  maxTimeoutSeconds: z.number().int().min(1),
  extra: z.looseObject({ assetTransferMethod: z.literal('eip3009').optional() }).optional(),
});

export function decodeHeader(header: string): unknown {
  if (header.length > MAX_HEADER || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) return undefined;
  try {
    return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

/** The first entry of a `PAYMENT-REQUIRED` header that can be paid, or undefined. */
export function parsePaymentRequired(header: string): Terms | undefined {
  const parsed = paymentRequired.safeParse(decodeHeader(header));
  if (!parsed.success) return undefined;
  for (const accepted of parsed.data.accepts) {
    const entry = exactEntry.safeParse(accepted);
    if (!entry.success || !findAsset(entry.data.network, entry.data.asset)) continue;
    const { network, asset, payTo, amount, maxTimeoutSeconds } = entry.data;
    return {
      network,
      asset: asset.toLowerCase(),
      payTo: payTo.toLowerCase(),
      amountMicros: BigInt(amount),
      maxTimeoutSeconds,
      accepted,
      ...(parsed.data.resource ? { resource: parsed.data.resource } : {}),
    };
  }
  return undefined;
}
