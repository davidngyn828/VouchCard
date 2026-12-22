import { randomBytes } from 'node:crypto';
import type { Db } from '@vouchcard/db';
import { simulatedSettle } from '@vouchcard/rail-adapters';

/** A paid API: asks for `amount` with a 402 and accepts the payment the way a facilitator would. */
export function seller(db: Db, amount = 4000n, options: { timeout?: number; payTo?: string } = {}) {
  const payTo = options.payTo ?? `0x${randomBytes(20).toString('hex')}`;
  const required = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: { url: 'https://api.example/data' },
      accepts: [{
        scheme: 'exact', network: 'eip155:84532', amount: amount.toString(), payTo,
        asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', maxTimeoutSeconds: options.timeout ?? 60,
        extra: { name: 'USDC', version: '2' },
      }],
    }),
  ).toString('base64');
  return { payTo, required, settle: (header: string, now = new Date()) => simulatedSettle(db, header, { payTo, amountMicros: amount }, now) };
}
