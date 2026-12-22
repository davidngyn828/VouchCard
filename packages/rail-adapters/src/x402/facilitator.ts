import { chainUses, type Db } from '@vouchcard/db';
import { verifyTypedData } from 'viem';
import { z } from 'zod';
import { findAsset } from './assets';
import { typedData } from './sign';
import { decodeHeader } from './terms';

const hex = (bytes: string) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes}}$`)).transform((s) => s as `0x${string}`);
const digits = z.string().regex(/^\d{1,30}$/);
const payment = z.object({
  x402Version: z.literal(2),
  accepted: z.object({ network: z.string(), asset: z.string() }),
  payload: z.object({
    signature: hex('130'),
    authorization: z.object({
      from: hex('40'), to: hex('40'), value: digits, validAfter: digits, validBefore: digits, nonce: hex('64'),
    }),
  }),
});

/**
 * What a facilitator and token contract would do with a payment header, for tests and local runs:
 * check signature, recipient, amount and time window, then spend the nonce. False if any of it fails.
 */
export async function simulatedSettle(
  db: Db,
  header: string,
  expected: { payTo: string; amountMicros: bigint },
  now: Date,
): Promise<boolean> {
  const parsed = payment.safeParse(decodeHeader(header));
  if (!parsed.success) return false;
  const { accepted, payload } = parsed.data;
  const { signature, authorization: a } = payload;
  const known = findAsset(accepted.network, accepted.asset);
  const seconds = Math.floor(now.getTime() / 1000);
  if (!known || a.to.toLowerCase() !== expected.payTo.toLowerCase() || BigInt(a.value) !== expected.amountMicros) return false;
  if (seconds <= Number(a.validAfter) || seconds >= Number(a.validBefore)) return false;
  const auth = { ...a, value: BigInt(a.value), validAfter: Number(a.validAfter), validBefore: Number(a.validBefore) };
  const signedByPayer = await verifyTypedData({ address: a.from, signature, ...typedData(known.network, known.asset, auth) })
    .catch(() => false);
  if (!signedByPayer) return false;
  const spent = await db
    .insert(chainUses)
    .values({ network: known.network, asset: known.asset, payer: a.from.toLowerCase(), nonce: a.nonce })
    .onConflictDoNothing()
    .returning();
  return spent.length === 1;
}
