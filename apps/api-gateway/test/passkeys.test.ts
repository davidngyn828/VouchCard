import { createHash, randomUUID } from 'node:crypto';
import { registrationCodes } from '@vouchcard/db';
import { registerBytes, removalBytes, signinBytes } from '@vouchcard/mandate-dsl';
import { softPasskey } from '@vouchcard/mandate-dsl/testing';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { issueCode } from '../src/codes';
import { db, gateway, get, ORIGIN, organization, post, principal, register, session, signIn, type Gateway, type Passkey } from './helpers';

const app = gateway();

describe('registration', () => {
  test('a code registers one passkey, once', async () => {
    const who = await organization();
    const first = await register(app, who);
    expect(first.res.statusCode).toBe(200);
    expect((await register(app, who, softPasskey(), first.code)).res.statusCode).toBe(401);
  });

  test('a wrong or expired code is 401, and only its hash is stored', async () => {
    const who = await organization();
    expect((await register(app, who, softPasskey(), 'wrong')).res.statusCode).toBe(401);
    const code = await issueCode(db, who, new Date(Date.now() - 601_000));
    expect((await register(app, who, softPasskey(), code)).res.statusCode).toBe(401);
    const hash = createHash('sha256').update(code).digest('hex');
    expect(await db.select().from(registrationCodes).where(eq(registrationCodes.codeHash, hash))).toHaveLength(1);
    expect(code.length).toBeGreaterThanOrEqual(22);
  });

  test('two registrations at once with one code make one passkey', async () => {
    const who = await organization();
    const code = await issueCode(db, who, new Date());
    const both = await Promise.all([register(app, who, softPasskey(), code), register(app, who, softPasskey(), code)]);
    expect(both.map((r) => r.res.statusCode).sort()).toEqual([200, 401]);
  });

  test('a create for another origin or nonce is refused and leaves the code usable', async () => {
    const who = await organization();
    const code = await issueCode(db, who, new Date());
    const passkey = softPasskey();
    for (const registration of [
      () => passkey.registration(registerBytes('other')),
      (nonce: string) => passkey.registration(registerBytes(nonce), { origin: 'http://evil.example' }),
    ]) {
      const { nonce } = (await post(app, '/v1/register/options', { code })).json();
      const res = await post(app, '/v1/register', {
        code, nonce, name: 'x', credentialId: passkey.key.credentialId, ...registration(nonce),
      });
      expect(res.statusCode).toBe(400);
    }
    expect((await register(app, who, passkey, code)).res.statusCode).toBe(200);
  });
});

describe('sessions', () => {
  test('signing in sets a strict http-only cookie that reads', async () => {
    const who = await organization();
    const { passkey } = await register(app, who);
    const { res, headers } = await signIn(app, passkey);
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toMatch(/^vouch_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=1800$/);
    expect((await get(app, '/v1/me', headers)).json()).toEqual({ orgId: who.orgId, principalId: who.principalId });
  });

  test('a reused nonce, an unknown passkey and a bad assertion do not sign in', async () => {
    const w = await session(app);
    const first = await signIn(app, w.passkey);
    const again = await post(app, '/v1/signin', { nonce: first.nonce, passkey: w.passkey.sign(signinBytes(first.nonce)) });
    expect(again.statusCode).toBe(401);
    expect((await signIn(app, softPasskey())).res.statusCode).toBe(401);
    const { nonce } = (await post(app, '/v1/signin/options')).json();
    const wrong = await post(app, '/v1/signin', { nonce, passkey: w.passkey.sign(registerBytes(nonce)) });
    expect(wrong.statusCode).toBe(401);
  });

  test('without a session, or after signing out, reading is 401', async () => {
    const w = await session(app);
    expect((await get(app, '/v1/me')).statusCode).toBe(401);
    expect((await get(app, '/v1/me', { cookie: 'vouch_session=forged' })).statusCode).toBe(401);
    await post(app, '/v1/signout', undefined, w.headers);
    expect((await get(app, '/v1/me', w.headers)).statusCode).toBe(401);
  });

  test('a request that changes something without the console origin is 403', async () => {
    const who = await organization();
    const code = await issueCode(db, who, new Date());
    for (const origin of ['http://evil.example', undefined]) {
      const res = await app.inject({
        method: 'POST', url: '/v1/register/options', payload: { code }, headers: origin ? { origin } : {},
      });
      expect(res.statusCode).toBe(403);
    }
    expect(ORIGIN).toBe('http://localhost:3000');
  });
});

describe('removal', () => {
  const remove = (a: Gateway, target: Passkey, signer: Passkey, headers: Record<string, string>) =>
    post(a, `/v1/passkeys/${target.key.credentialId}/remove`,
      { passkey: signer.sign(removalBytes(target.key.credentialId)) }, headers);

  async function two() {
    const w = await session(app);
    const second = (await register(app, w)).passkey;
    return { ...w, second };
  }

  test('removal needs my passkey’s signature and ends the removed one’s sessions', async () => {
    const w = await two();
    const theirs = await signIn(app, w.second);
    expect((await remove(app, w.second, softPasskey(), w.headers)).statusCode).toBe(400);
    expect((await remove(app, w.second, w.passkey, w.headers)).statusCode).toBe(200);
    expect((await get(app, '/v1/me', theirs.headers)).statusCode).toBe(401);
    expect((await signIn(app, w.second)).res.statusCode).toBe(401);
    const list = (await get(app, '/v1/passkeys', w.headers)).json();
    expect(list).toMatchObject([{ credentialId: w.passkey.key.credentialId, name: 'laptop', current: true }]);
    expect(list).toHaveLength(1);
  });

  test("I cannot see or remove another principal's passkey", async () => {
    const w = await session(app);
    const other = await session(app, { orgId: w.orgId, principalId: await principal(w.orgId) });
    expect((await get(app, '/v1/passkeys', w.headers)).json()).toHaveLength(1);
    expect((await remove(app, other.passkey, w.passkey, w.headers)).statusCode).toBe(404);
    expect((await get(app, '/v1/me', other.headers)).statusCode).toBe(200);
  });

  test('the last passkey stays, even when two removals race', async () => {
    for (let round = 0; round < 3; round++) {
      const w = await two();
      const theirs = await signIn(app, w.second);
      const results = await Promise.all([
        remove(app, w.second, w.passkey, w.headers), remove(app, w.passkey, w.second, theirs.headers),
      ]);
      // The loser is refused: 409 for the last one, or 400 or 401 if its own passkey went first.
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    }
    const only = await session(app);
    expect((await remove(app, only.passkey, only.passkey, only.headers)).statusCode).toBe(409);
  });

  test('a removed credential id cannot be registered again', async () => {
    const w = await two();
    await remove(app, w.second, w.passkey, w.headers);
    expect((await register(app, w, w.second)).res.statusCode).toBe(400);
  });
});

test('no log line holds a code or session token', async () => {
  const lines: string[] = [];
  const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(' '))));
  const who = await organization();
  const { passkey, code } = await register(app, who);
  const { headers } = await signIn(app, passkey);
  await register(app, who, softPasskey(), code);
  await post(app, '/v1/register/options', { code: randomUUID(), extra: true });
  spies.forEach((spy) => spy.mockRestore());
  expect(lines.join('\n')).not.toContain(code);
  expect(lines.join('\n')).not.toContain(headers.cookie.split('=')[1]);
});
