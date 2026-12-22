import { generateKeyPairSync, sign, verify } from 'node:crypto';
import canonicalize from 'canonicalize';
import { mandateSchema, signedMandateSchema, type Mandate, type SignedMandate } from './schema';

const DOMAIN = 'vouchcard:mandate:v1\n';

const signedBytes = (mandate: Mandate) => Buffer.from(DOMAIN + canonicalize(mandate));

export function generateKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function signMandate(mandate: Mandate, privateKeyPem: string): SignedMandate {
  mandateSchema.parse(mandate);
  return { mandate, signature: sign(null, signedBytes(mandate), privateKeyPem).toString('base64') };
}

export function verifyMandate(signed: unknown, publicKeyPem: string): boolean {
  const parsed = signedMandateSchema.safeParse(signed);
  if (!parsed.success) return false;
  try {
    return verify(null, signedBytes(parsed.data.mandate), publicKeyPem, Buffer.from(parsed.data.signature, 'base64'));
  } catch {
    return false; // unusable public key
  }
}
