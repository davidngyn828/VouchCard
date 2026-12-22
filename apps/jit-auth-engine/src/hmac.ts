import { createHmac, timingSafeEqual } from 'node:crypto';

export const signWebhook = (secret: string, timestamp: string, rawBody: string): string =>
  createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');

export function verifyWebhook(secret: string, timestamp: string, rawBody: string, signature: string, now: Date): boolean {
  if (!(Math.abs(now.getTime() - Date.parse(timestamp)) <= 300_000)) return false;
  const expected = Buffer.from(signWebhook(secret, timestamp, rawBody));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
