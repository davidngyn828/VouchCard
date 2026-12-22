import { describe, expect, test } from 'vitest';
import {
  generateKeyPair, hashRequest, signDecision, signMandate, signRequest, verifyDecision, verifyRequest,
  type Decision, type SignedParts,
} from '../src/index';
import { makeMandate } from './fixtures';

const keys = generateKeyPair();
const now = new Date('2027-01-15T12:00:00.000Z');
const parts: SignedParts = {
  orgId: 'org', actorId: 'did:x:1', method: 'POST', path: '/v1/intents/clear', timestamp: now.toISOString(), body: '{"a":1}',
};
const check = (p: SignedParts, at = now) => verifyRequest(p, signRequest(parts, keys.privateKeyPem), keys.publicKeyPem, at);

describe('request signatures', () => {
  test('round trip', () => expect(check(parts)).toBe(true));

  test.each(['orgId', 'actorId', 'method', 'path', 'timestamp', 'body'] as const)('a changed %s fails', (field) => {
    const changed = field === 'timestamp' ? new Date(now.getTime() + 1000).toISOString() : `${parts[field]}x`;
    expect(check({ ...parts, [field]: changed })).toBe(false);
  });

  test('stale or future timestamps fail, 299 s passes', () => {
    expect(check(parts, new Date(now.getTime() + 299_000))).toBe(true);
    expect(check(parts, new Date(now.getTime() + 301_000))).toBe(false);
    expect(check(parts, new Date(now.getTime() - 301_000))).toBe(false);
  });

  test('junk never throws', () => {
    const bad = { ...parts, timestamp: 'yesterday' };
    expect(verifyRequest(bad, signRequest(bad, keys.privateKeyPem), keys.publicKeyPem, now)).toBe(false);
    expect(verifyRequest(parts, 'x', 'not a key', now)).toBe(false);
  });
});

describe('decision signatures', () => {
  const decision: Decision = { clearanceId: 'c', requestHash: hashRequest({ a: 1, b: 2 }), maxMicros: '10', decision: 'APPROVE' };

  test('round trip, and the request hash ignores key order', () => {
    expect(hashRequest({ b: 2, a: 1 })).toBe(decision.requestHash);
    expect(verifyDecision(decision, signDecision(decision, keys.privateKeyPem), keys.publicKeyPem)).toBe(true);
  });

  test.each<Partial<Decision>>([{ maxMicros: '11' }, { decision: 'REJECT' }, { requestHash: 'x' }, { clearanceId: 'd' }])(
    'changed %j fails',
    (change) => {
      const signature = signDecision(decision, keys.privateKeyPem);
      expect(verifyDecision({ ...decision, ...change }, signature, keys.publicKeyPem)).toBe(false);
    },
  );

  test('a mandate signature is not a decision signature', () => {
    const { signature } = signMandate(makeMandate(), keys.privateKeyPem);
    expect(verifyDecision(decision, signature, keys.publicKeyPem)).toBe(false);
  });
});
