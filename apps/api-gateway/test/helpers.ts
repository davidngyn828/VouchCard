import { randomUUID } from 'node:crypto';
import { createDb } from '@vouchcard/db';
import { TEST_GATEWAY_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, registerBytes, signinBytes } from '@vouchcard/mandate-dsl';
import { softPasskey } from '@vouchcard/mandate-dsl/testing';
import { createRedis } from '@vouchcard/unlock-store';
import { afterAll, beforeAll, expect } from 'vitest';
import { buildGateway, type GatewayDeps } from '../src/app';
import { issueCode } from '../src/codes';

export const ORIGIN = 'http://localhost:3000';
export const { db, close } = createDb(TEST_GATEWAY_URL, 20);
export const redis = createRedis(TEST_REDIS_URL);
beforeAll(() => redis.connect());
afterAll(async () => {
  await redis.quit();
  await close();
});

export type Gateway = ReturnType<typeof buildGateway>;
export type Passkey = ReturnType<typeof softPasskey>;

export const gateway = (overrides: Partial<GatewayDeps> = {}) =>
  buildGateway({
    db, ledger: createLedger({ db, now: overrides.now }), redis, origin: ORIGIN,
    gatekeeperUrl: 'http://127.0.0.1:1', ...overrides,
  });

export function post(app: Gateway, url: string, body?: object, headers: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url, payload: body, headers: { origin: ORIGIN, ...headers } });
}

export const get = (app: Gateway, url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });

export async function organization(now?: () => Date) {
  const ledger = createLedger({ db, now });
  const orgId = await ledger.createOrganization({ name: 'console' });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: 1_000_000_000n });
  return { ledger, orgId, principalId: await principal(orgId) };
}

export async function principal(orgId: string) {
  const principalId = randomUUID();
  await createLedger({ db }).addPrincipalKey({ orgId, principalId, publicKeyPem: generateKeyPair().publicKeyPem });
  return principalId;
}

export type Who = { orgId: string; principalId: string };

export async function register(app: Gateway, who: Who, passkey: Passkey = softPasskey(), code?: string) {
  code ??= await issueCode(db, who, new Date());
  const options = await post(app, '/v1/register/options', { code });
  if (options.statusCode !== 200) return { res: options, passkey, code };
  const { nonce } = options.json();
  const res = await post(app, '/v1/register', {
    code, nonce, name: 'laptop', credentialId: passkey.key.credentialId, ...passkey.registration(registerBytes(nonce)),
  });
  return { res, passkey, code };
}

export async function signIn(app: Gateway, passkey: Passkey) {
  const { nonce } = (await post(app, '/v1/signin/options')).json();
  const res = await post(app, '/v1/signin', { nonce, passkey: passkey.sign(signinBytes(nonce)) });
  const cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  return { res, nonce, headers: { cookie } };
}

/** A principal with a registered passkey, signed in. */
export async function session(app: Gateway, who?: Who) {
  const w = who ? { ...who, ledger: createLedger({ db }) } : await organization();
  const { passkey, res } = await register(app, w);
  expect(res.statusCode).toBe(200);
  const { headers } = await signIn(app, passkey);
  return { ...w, passkey, headers };
}
