import { describe, expect, test } from 'vitest';
import { loadConfig } from '../src/config';

const env = {
  PROXY_DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://x', CARD_REVEAL_SECRET: 's', CARD_ISSUER_URL: 'http://127.0.0.1:4008',
};

describe('settings', () => {
  test('lists shops and processors by origin', () => {
    const config = loadConfig({ ...env, PROXY_SHOPS: 'https://shop.example, http://127.0.0.1:4009/', PROXY_PROCESSORS: 'https://pay.example:8443' });
    expect(config.shops).toEqual(['https://shop.example', 'http://127.0.0.1:4009']);
    expect(config.processors).toEqual(['https://pay.example:8443']);
  });

  test.each(['http://shop.example', 'https://shop.example/pay', 'https://user@shop.example', 'https://shop.example?a=1', 'shop.example', 'ftp://shop.example'])(
    'refuses %s as an origin', (entry) => {
      expect(() => loadConfig({ ...env, PROXY_SHOPS: entry })).toThrow('PROXY_SHOPS');
      expect(() => loadConfig({ ...env, PROXY_PROCESSORS: entry })).toThrow('PROXY_PROCESSORS');
    });

  test('an empty list is allowed and lists nothing', () => {
    expect(loadConfig(env)).toMatchObject({ shops: [], processors: [] });
  });

  test.each([
    { DEBUG: 'pw:api' }, { DEBUG: 'app,pw:protocol' }, { DEBUG: '*' }, { PWDEBUG: '1' }, { DEBUG_FILE: '/tmp/x' },
    // The debug library matches a wildcard anywhere.
    { DEBUG: 'pw*' }, { DEBUG: 'p*' }, { DEBUG: 'x,pw*' }, { DEBUG: 'app *:api' },
    // Without this the browser reaches local addresses around the gate.
    { PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK: '1' },
  ])(
    'refuses to start when the browser library would print what it types: %j', (extra) => {
      expect(() => loadConfig({ ...env, ...extra })).toThrow('browser library');
    });

  test('other debug settings are fine', () => {
    expect(loadConfig({ ...env, DEBUG: 'fastify:*,px*,-pw:*' }).shops).toEqual([]);
  });

  test('names what is missing', () => {
    expect(() => loadConfig({ ...env, CARD_REVEAL_SECRET: undefined })).toThrow('CARD_REVEAL_SECRET');
  });
});
