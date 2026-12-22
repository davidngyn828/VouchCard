import { describe, expect, test } from 'vitest';
import { generateKeyPair, mandateSchema, signMandate, verifyMandate } from '../src/index';
import { makeMandate } from './fixtures';

describe('signing', () => {
  const keys = generateKeyPair();

  test('round trip verifies, independent of key order', () => {
    const s = signMandate(makeMandate(), keys.privateKeyPem);
    expect(verifyMandate(s, keys.publicKeyPem)).toBe(true);
    const reordered = { signature: s.signature, mandate: Object.fromEntries(Object.entries(s.mandate).reverse()) };
    expect(verifyMandate(reordered, keys.publicKeyPem)).toBe(true);
  });

  test('tampering, wrong key and junk fail', () => {
    const s = signMandate(makeMandate(), keys.privateKeyPem);
    expect(verifyMandate({ ...s, mandate: { ...s.mandate, max_per_tx: '999000000000' } }, keys.publicKeyPem)).toBe(false);
    expect(verifyMandate(s, generateKeyPair().publicKeyPem)).toBe(false);
    expect(verifyMandate(null, keys.publicKeyPem)).toBe(false);
    expect(verifyMandate(s, 'not a key')).toBe(false);
  });

  test.each(['1.5', '-1', '1e6', 100])('refuses amount %s', (bad) => {
    expect(mandateSchema.safeParse({ ...makeMandate(), max_per_tx: bad }).success).toBe(false);
  });

  test('refuses unknown fields', () => {
    expect(mandateSchema.safeParse({ ...makeMandate(), extra: 1 }).success).toBe(false);
  });
});
