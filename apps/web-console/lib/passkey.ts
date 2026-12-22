/** The browser's passkey calls. Every challenge is bytes built here, never bytes a server sent. */
import { challengeFor, registerBytes, signinBytes } from '@vouchcard/mandate-dsl/bytes';
import type { PasskeyProof } from '@vouchcard/mandate-dsl/schema';
import { api } from './api';

const ES256 = -7;

const encode = (data: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(data))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The person dismissed the prompt, or it timed out. */
const cancelled = (error: unknown) => error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name);

/** Null when the person cancels: nothing was signed. */
export async function signWith(bytes: Uint8Array): Promise<PasskeyProof | null> {
  try {
    const credential = (await navigator.credentials.get({
      publicKey: { challenge: await challengeFor(bytes), userVerification: 'required' },
    })) as PublicKeyCredential | null;
    if (!credential) return null;
    const response = credential.response as AuthenticatorAssertionResponse;
    return {
      credentialId: encode(credential.rawId),
      authenticatorData: encode(response.authenticatorData),
      clientDataJSON: encode(response.clientDataJSON),
      signature: encode(response.signature),
    };
  } catch (error) {
    if (cancelled(error)) return null;
    throw error;
  }
}

/** False when the person cancels. */
export async function register(code: string, name: string): Promise<boolean> {
  const { nonce, rpId } = await api<{ nonce: string; rpId: string }>('/v1/register/options', { method: 'POST', body: { code } });
  let credential: PublicKeyCredential | null;
  try {
    credential = (await navigator.credentials.create({
      publicKey: {
        challenge: await challengeFor(registerBytes(nonce)),
        rp: { id: rpId, name: 'VouchCard' },
        // A fresh id each time, so a second passkey never silently overwrites the first.
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name, displayName: name },
        pubKeyCredParams: [{ type: 'public-key', alg: ES256 }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        attestation: 'none',
      },
    })) as PublicKeyCredential | null;
  } catch (error) {
    if (cancelled(error)) return false;
    throw error;
  }
  if (!credential) return false;
  const response = credential.response as AuthenticatorAttestationResponse;
  await api('/v1/register', {
    method: 'POST',
    body: {
      code, nonce, name,
      credentialId: encode(credential.rawId),
      publicKey: encode(response.getPublicKey()!),
      clientDataJSON: encode(response.clientDataJSON),
      authenticatorData: encode(response.getAuthenticatorData()),
    },
  });
  return true;
}

/** False when the person cancels. */
export async function signIn(): Promise<boolean> {
  const { nonce } = await api<{ nonce: string }>('/v1/signin/options', { method: 'POST' });
  const passkey = await signWith(signinBytes(nonce));
  if (!passkey) return false;
  await api('/v1/signin', { method: 'POST', body: { nonce, passkey } });
  return true;
}
