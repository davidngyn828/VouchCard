/** The exact bytes each kind of signature covers. Runs in a browser too: no `node:` imports. */
import canonicalize from 'canonicalize';
import type { Decision } from './requests';
import type { Mandate } from './schema';

const encoder = new TextEncoder();
const domain = (name: string, body: string) => encoder.encode(`vouchcard:${name}:v1\n${body}`);

export const mandateBytes = (mandate: Mandate) => domain('mandate', canonicalize(mandate)!);
export const decisionBytes = (decision: Decision) => domain('approval', canonicalize(decision)!);
export const revocationBytes = (mandateId: string) => domain('revoke', canonicalize({ mandateId })!);
export const removalBytes = (credentialId: string) => domain('passkey-removal', canonicalize({ credentialId })!);
export const signinBytes = (nonce: string) => domain('signin', nonce);
export const registerBytes = (nonce: string) => domain('register', nonce);

/** SHA-256, the WebAuthn challenge for some signed bytes. */
export async function challengeFor(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
}

/** `hashRequest`, for a browser. */
export async function requestHashOf(request: object): Promise<string> {
  const digest = await challengeFor(encoder.encode(canonicalize(request)!));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
