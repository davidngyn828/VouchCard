/**
 * Checking passkey (WebAuthn, ES256) signatures. Synchronous, because the spend check verifies a
 * mandate inside a database transaction.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import type { PasskeyProof } from './schema';

export type PasskeyKey = { credentialId: string; publicKeyPem: string; rpId: string; origin: string };

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest();
const from = (value: string) => Buffer.from(value, 'base64url');

type Expected = { bytes: Uint8Array; rpId: string; origin: string };

/** The client data and authenticator data say what we asked for, from our origin, with the person verified. */
function ceremony(type: 'webauthn.get' | 'webauthn.create', clientDataJSON: string, authenticatorData: string, expected: Expected) {
  const clientData = from(clientDataJSON);
  const client = JSON.parse(clientData.toString('utf8'));
  const authData = from(authenticatorData);
  const flags = authData[32] ?? 0;
  const ok = client.type === type
    && client.challenge === sha256(expected.bytes).toString('base64url')
    && client.origin === expected.origin
    && client.crossOrigin !== true
    && authData.length >= 37
    && authData.subarray(0, 32).equals(sha256(expected.rpId))
    && (flags & USER_PRESENT) !== 0
    && (flags & USER_VERIFIED) !== 0;
  return ok ? { clientData, authData } : null;
}

export function verifyPasskey(bytes: Uint8Array, proof: PasskeyProof, key: PasskeyKey): boolean {
  try {
    if (proof.credentialId !== key.credentialId) return false;
    const data = ceremony('webauthn.get', proof.clientDataJSON, proof.authenticatorData, { ...key, bytes });
    if (!data) return false;
    const signed = Buffer.concat([data.authData, sha256(data.clientData)]);
    return verify('sha256', signed, key.publicKeyPem, from(proof.signature));
  } catch {
    return false; // unreadable client data or key
  }
}

/** A new passkey's public key, if its creation answered our challenge. Nothing here proves who made it. */
export function checkRegistration(
  input: { clientDataJSON: string; authenticatorData: string; publicKey: string },
  expected: Expected,
): { publicKeyPem: string } | null {
  try {
    if (!ceremony('webauthn.create', input.clientDataJSON, input.authenticatorData, expected)) return null;
    const key = createPublicKey({ key: from(input.publicKey), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    return { publicKeyPem: key.export({ type: 'spki', format: 'pem' }) as string };
  } catch {
    return null;
  }
}
