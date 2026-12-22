import { createHash, sign, verify } from 'node:crypto';
import canonicalize from 'canonicalize';

const MAX_SKEW_MS = 300_000;

export type SignedParts = {
  orgId: string; actorId: string; method: string; path: string; timestamp: string; body: string;
};

export type Decision = { clearanceId: string; requestHash: string; maxMicros: string; decision: 'APPROVE' | 'REJECT' };

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Hash of a stored purchase request, independent of key order. */
export const hashRequest = (request: object): string => sha256(canonicalize(request)!);

const requestBytes = (p: SignedParts) =>
  Buffer.from(
    ['vouchcard:request:v1', p.orgId, p.actorId, p.method.toUpperCase(), p.path, p.timestamp, sha256(p.body)].join('\n'),
  );

const decisionBytes = (d: Decision) => Buffer.from(`vouchcard:approval:v1\n${canonicalize(d)}`);

function check(bytes: Buffer, signature: string, publicKeyPem: string): boolean {
  try {
    return verify(null, bytes, publicKeyPem, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export const signRequest = (parts: SignedParts, privateKeyPem: string): string =>
  sign(null, requestBytes(parts), privateKeyPem).toString('base64');

export function verifyRequest(parts: SignedParts, signature: string, publicKeyPem: string, now: Date): boolean {
  // NaN compares false, so an unreadable timestamp is refused.
  if (!(Math.abs(now.getTime() - Date.parse(parts.timestamp)) <= MAX_SKEW_MS)) return false;
  return check(requestBytes(parts), signature, publicKeyPem);
}

export const signDecision = (decision: Decision, privateKeyPem: string): string =>
  sign(null, decisionBytes(decision), privateKeyPem).toString('base64');

export const verifyDecision = (decision: Decision, signature: string, publicKeyPem: string): boolean =>
  check(decisionBytes(decision), signature, publicKeyPem);
