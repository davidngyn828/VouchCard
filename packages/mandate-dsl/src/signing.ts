import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mandateBytes } from './bytes';
import { verifyPasskey, type PasskeyKey } from './passkey';
import { mandateSchema, signedMandateSchema, type Mandate, type SignedMandate } from './schema';

export function generateKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function signMandate(mandate: Mandate, privateKeyPem: string): { mandate: Mandate; signature: string } {
  mandateSchema.parse(mandate);
  return { mandate, signature: sign(null, mandateBytes(mandate), privateKeyPem).toString('base64') };
}

/** An Ed25519 public key verifies only the `signature` form; a passkey only the `passkey` form. */
export function verifyMandate(signed: unknown, signer: string | PasskeyKey): boolean {
  const parsed = signedMandateSchema.safeParse(signed);
  if (!parsed.success) return false;
  const { data } = parsed;
  if (typeof signer !== 'string') return 'passkey' in data && verifyPasskey(mandateBytes(data.mandate), data.passkey, signer);
  if (!('signature' in data)) return false;
  try {
    return verify(null, mandateBytes(data.mandate), signer, Buffer.from(data.signature, 'base64'));
  } catch {
    return false; // unusable public key
  }
}
