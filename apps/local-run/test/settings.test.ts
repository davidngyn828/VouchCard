import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { loadSettings, PORTS, services } from '../src/settings';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const envs = (env: Record<string, string> = {}) =>
  Object.fromEntries(services(loadSettings(env, root), PORTS, root).map((s) => [s.name, s.env]));

describe('what each service is given', () => {
  test('only its own variables', () => {
    const by = envs();
    expect(Object.keys(by).length).toBe(12);
    expect(Object.keys(by).filter((n) => by[n]!.WALLET_PRIVATE_KEY)).toEqual(['payment']);
    expect(by.payment!.WALLET_PRIVATE_KEY).toMatch(/^0x[0-9a-f]{64}$/);
    expect(by.gatekeeper).toMatchObject({ VERIFIER: 'fake', PORT: '4001' });
    expect(by.proxy!.DATABASE_URL).toBeUndefined();
    expect(by.proxy).toMatchObject({ PROXY_SHOPS: 'http://127.0.0.1:4009', CARD_ISSUER_URL: 'http://127.0.0.1:4008' });
    expect(by.console).toMatchObject({ GATEWAY_URL: 'http://127.0.0.1:4010' });
  });

  test('with an API key the check is the real one', () => {
    const by = envs({ ANTHROPIC_API_KEY: 'k' });
    expect(by.gatekeeper!.VERIFIER).toBeUndefined();
    expect(by.gatekeeper!.ANTHROPIC_API_KEY).toBe('k');
    expect(Object.keys(by).filter((n) => by[n]!.ANTHROPIC_API_KEY)).toEqual(['gatekeeper']);
  });

  test('a value of your own is used instead of the default', () => {
    expect(envs({ WEBHOOK_SECRET: 'mine' }).webhook!.WEBHOOK_SECRET).toBe('mine');
  });

  test('production is refused', () => {
    expect(() => loadSettings({ NODE_ENV: 'production' }, root)).toThrow('production');
  });
});
