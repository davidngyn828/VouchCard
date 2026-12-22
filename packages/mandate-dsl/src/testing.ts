/** A software passkey for tests: builds the same bytes a browser's authenticator returns. */
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { PasskeyKey } from './passkey';
import type { PasskeyProof } from './schema';

export type Overrides = { type?: string; origin?: string; rpId?: string; flags?: number; crossOrigin?: boolean };

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest();
const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64url');

export function softPasskey(options: { rpId?: string; origin?: string } = {}) {
  const rpId = options.rpId ?? 'localhost';
  const origin = options.origin ?? 'http://localhost:3000';
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = b64(publicKey.export({ type: 'spki', format: 'der' }));
  const key: PasskeyKey = {
    credentialId: b64(randomBytes(16)), publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string, rpId, origin,
  };

  const parts = (type: string, bytes: Uint8Array, o: Overrides) => {
    const clientData = Buffer.from(JSON.stringify({
      type: o.type ?? type, challenge: b64(sha256(bytes)), origin: o.origin ?? origin, crossOrigin: o.crossOrigin ?? false,
    }));
    // rpIdHash, flags (user present and verified), signature counter.
    const authData = Buffer.concat([sha256(o.rpId ?? rpId), Buffer.from([o.flags ?? 0x05]), Buffer.alloc(4)]);
    return { clientData, authData };
  };

  return {
    key,
    spki,
    sign(bytes: Uint8Array, overrides: Overrides = {}): PasskeyProof {
      const { clientData, authData } = parts('webauthn.get', bytes, overrides);
      return {
        credentialId: key.credentialId,
        authenticatorData: b64(authData),
        clientDataJSON: b64(clientData),
        signature: b64(sign('sha256', Buffer.concat([authData, sha256(clientData)]), privateKey)),
      };
    },
    registration(bytes: Uint8Array, overrides: Overrides = {}) {
      const { clientData, authData } = parts('webauthn.create', bytes, overrides);
      return { clientDataJSON: b64(clientData), authenticatorData: b64(authData), publicKey: spki };
    },
  };
}
