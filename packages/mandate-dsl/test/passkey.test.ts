import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  decisionBytes, mandateBytes, registerBytes, removalBytes, requestHashOf, revocationBytes, signinBytes,
} from '../src/bytes';
import { evaluateMandate, type SpendContext } from '../src/evaluate';
import { checkRegistration, verifyPasskey } from '../src/passkey';
import { hashRequest } from '../src/requests';
import { generateKeyPair, signMandate, verifyMandate } from '../src/signing';
import { softPasskey } from '../src/testing';
import { makeMandate } from './fixtures';

const bytes = revocationBytes('m1');
const passkey = softPasskey();

test('a real assertion verifies', () => {
  expect(verifyPasskey(bytes, passkey.sign(bytes), passkey.key)).toBe(true);
});

test.each([
  { type: 'webauthn.create' }, { origin: 'http://evil.example' }, { rpId: 'evil.example' },
  { flags: 0x01 }, { flags: 0x04 }, { crossOrigin: true },
])('%o is refused', (overrides) => {
  expect(verifyPasskey(bytes, passkey.sign(bytes, overrides), passkey.key)).toBe(false);
});

test('other bytes, another key, another credential id and garbage fields are refused, never thrown', () => {
  const proof = passkey.sign(bytes);
  expect(verifyPasskey(revocationBytes('m2'), proof, passkey.key)).toBe(false);
  expect(verifyPasskey(bytes, proof, { ...softPasskey().key, credentialId: passkey.key.credentialId })).toBe(false);
  expect(verifyPasskey(bytes, { ...proof, credentialId: 'other' }, passkey.key)).toBe(false);
  expect(verifyPasskey(bytes, proof, { ...passkey.key, publicKeyPem: 'nonsense' })).toBe(false);
  for (const field of ['authenticatorData', 'clientDataJSON', 'signature'] as const) {
    expect(verifyPasskey(bytes, { ...proof, [field]: 'AAAA' }, passkey.key)).toBe(false);
    expect(verifyPasskey(bytes, { ...proof, [field]: '' }, passkey.key)).toBe(false);
  }
});

test('each kind of signed bytes is its own domain', () => {
  const nonce = 'n';
  const signIn = passkey.sign(signinBytes(nonce));
  const others = [
    registerBytes(nonce), revocationBytes(nonce), removalBytes(nonce),
    decisionBytes({ clearanceId: nonce, requestHash: 'h', maxMicros: '1', decision: 'APPROVE' }),
    mandateBytes(makeMandate()),
  ];
  for (const other of others) expect(verifyPasskey(other, signIn, passkey.key)).toBe(false);
});

describe('mandates', () => {
  const mandate = makeMandate();
  const signed = { mandate, passkey: passkey.sign(mandateBytes(mandate)) };
  const keys = generateKeyPair();
  const context: SpendContext = {
    now: new Date('2026-12-22T00:00:00Z'), agentDid: mandate.agent_did, amount: 1n, currency: 'USD', channel: 'card',
    mcc: '5734', spentToday: 0n, spentThisMonth: 0n, revoked: false,
  };

  test('a passkey-signed mandate evaluates like a signed one', () => {
    expect(verifyMandate(signed, passkey.key)).toBe(true);
    expect(evaluateMandate(signed, passkey.key, context).decision).toBe('ALLOW');
  });

  test('a passkey mandate is not accepted against an Ed25519 key, nor the reverse', () => {
    expect(evaluateMandate(signed, keys.publicKeyPem, context).reasons).toEqual(['BAD_SIGNATURE']);
    expect(verifyMandate(signMandate(mandate, keys.privateKeyPem), passkey.key)).toBe(false);
  });

  test('a changed passkey mandate is refused', () => {
    expect(verifyMandate({ ...signed, mandate: { ...mandate, max_per_tx: '1' } }, passkey.key)).toBe(false);
  });

  test('both forms at once, or neither, is malformed', () => {
    const both = { ...signed, signature: signMandate(mandate, keys.privateKeyPem).signature };
    expect(evaluateMandate(both, passkey.key, context).reasons).toEqual(['MALFORMED']);
    expect(evaluateMandate({ mandate }, passkey.key, context).reasons).toEqual(['MALFORMED']);
  });
});

describe('registration', () => {
  const expected = { bytes: registerBytes('n'), rpId: 'localhost', origin: 'http://localhost:3000' };

  test('a matching create is accepted and gives the key', () => {
    expect(checkRegistration(passkey.registration(registerBytes('n')), expected)?.publicKeyPem).toBe(passkey.key.publicKeyPem);
  });

  test.each([{ origin: 'http://evil.example' }, { type: 'webauthn.get' }, { rpId: 'evil.example' }, { flags: 0x01 }, { crossOrigin: true }])(
    '%o is refused',
    (overrides) => expect(checkRegistration(passkey.registration(registerBytes('n'), overrides), expected)).toBeNull(),
  );

  test('another challenge or a key that is not P-256 is refused', () => {
    expect(checkRegistration(passkey.registration(registerBytes('other')), expected)).toBeNull();
    const ed = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    for (const publicKey of [ed, p384, 'AAAA']) {
      expect(checkRegistration({ ...passkey.registration(registerBytes('n')), publicKey }, expected)).toBeNull();
    }
  });
});

test('requestHashOf equals hashRequest, whatever the key order', async () => {
  const request = { b: 'é', a: [{ d: 1, c: '2' }] };
  expect(await requestHashOf(request)).toBe(hashRequest({ a: [{ c: '2', d: 1 }], b: 'é' }));
});
