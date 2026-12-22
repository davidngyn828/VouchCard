import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair } from '@vouchcard/mandate-dsl';
import { afterAll, expect, test } from 'vitest';
import { loadConfig } from '../src/config';

const dir = mkdtempSync(join(tmpdir(), 'vouch-config-'));
afterAll(() => rmSync(dir, { recursive: true }));
const file = (name: string, content: string) => {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
};
const env = (keyFile: string) =>
  ({ VOUCHCARD_ORG_ID: randomUUID(), VOUCHCARD_AGENT_DID: 'did:example:a', VOUCHCARD_AGENT_KEY_FILE: keyFile });

test('loads the key and defaults', () => {
  const keys = generateKeyPair();
  expect(loadConfig(env(file('ok.pem', keys.privateKeyPem)))).toMatchObject({
    agentKeyPem: keys.privateKeyPem, gatekeeperUrl: 'http://127.0.0.1:4001', paymentUrl: 'http://127.0.0.1:4004', proxyUrl: 'http://127.0.0.1:4007',
    localHosts: [],
  });
});

test('a missing or wrong key file names the file and never its contents', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  for (const [path, content] of [[join(dir, 'absent.pem'), ''], [file('text.pem', 'SECRET-TEXT'), 'SECRET-TEXT'], [file('rsa.pem', rsa.privateKey), rsa.privateKey.split('\n')[1]!]]) {
    let message = '';
    try {
      loadConfig(env(path!));
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(path);
    if (content) expect(message).not.toContain(content);
  }
  expect(() => loadConfig({})).toThrow('VOUCHCARD_ORG_ID');
});
