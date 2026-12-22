import type { Page } from 'playwright';
import { describe, expect, test } from 'vitest';
import { startEgress } from '../src/egress';
import { request } from 'node:http';
import { connect } from 'node:net';
import { site, theBrowser } from './helpers';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(options: { trusted?: 'both' | 'allowed'; isPrivate?: (address: string) => boolean } = {}) {
  const other = await site(() => ({ headers: { 'access-control-allow-origin': '*' }, body: '<p>other</p>' }));
  const allowed = await site(({ url }) =>
    url.startsWith('/bounce') ? { status: 307, headers: { location: `${other.origin}/bounced` } } : { body: '<p>allowed</p>' });
  // Both are on this machine, so both must be trusted for the page to reach them before the lock.
  const trusted = options.trusted === 'allowed' ? [allowed.origin] : [allowed.origin, other.origin];
  const gate = await startEgress(trusted, options.isPrivate);
  const { server, username, password } = gate;
  const context = await (await theBrowser()).newContext({ proxy: { server, username, password }, serviceWorkers: 'block' });
  const page = await context.newPage();
  await page.goto(allowed.origin);
  const close = async () => {
    await context.close();
    await gate.close();
  };
  return { allowed, other, gate, page, close };
}

/** Run in the page and wait for the network to settle, whatever becomes of the request. */
const attempt = async (page: Page, script: string) => {
  await page.evaluate(script).catch(() => {});
  await sleep(500);
};

const post = (action: string) =>
  `const f = document.createElement('form'); f.method = 'post'; f.action = '${action}';
   const i = document.createElement('input'); i.name = 'n'; i.value = 'secret'; f.append(i); document.body.append(f); f.submit();`;

describe('the egress gate', () => {
  test('forwards everywhere before the lock, this machine included', async () => {
    const s = await setup();
    await attempt(s.page, `fetch('${s.other.origin}/early')`);
    expect(s.other.received.map((r) => r.url)).toEqual(['/early']);
    await s.close();
  });

  const ATTACKS: [string, (other: string) => string][] = [
    ['fetch', (other) => `fetch('${other}/x', { method: 'POST', body: 'secret', mode: 'no-cors' })`],
    ['a form post', (other) => post(`${other}/x`)],
    ['a redirect after a post', () => post('/bounce')],
    ['an image', (other) => `new Image().src = '${other}/x?secret'`],
    ['a websocket', (other) => `new WebSocket('${other.replace('http', 'ws')}/x')`],
    ['a beacon', (other) => `navigator.sendBeacon('${other}/x', 'secret')`],
  ];

  // The control: without this, an attempt that could never arrive would look contained.
  test.each(ATTACKS)('before the lock, %s reaches no local address that is not the shop', async (_name, script) => {
    const s = await setup({ trusted: 'allowed' });
    await attempt(s.page, script(s.other.origin));
    expect(s.other.received).toEqual([]);
    await s.close();
  });

  test('before the lock, an address that is not private is let through', async () => {
    const s = await setup({ trusted: 'allowed', isPrivate: () => false });
    await attempt(s.page, `fetch('${s.other.origin}/public')`);
    expect(s.other.received.map((r) => r.url)).toEqual(['/public']);
    await s.close();
  });

  test('another program on this machine cannot use the gate', async () => {
    const s = await setup();
    const { hostname, port } = new URL(s.gate.server);
    const plain = await new Promise<number>((resolve) => request(
      { host: hostname, port, path: `${s.other.origin}/x`, headers: { 'proxy-authorization': 'Basic d3Jvbmc6d3Jvbmc=' } },
      (response) => resolve(response.statusCode!),
    ).end());
    const tunnel = await new Promise<string>((resolve) => {
      const socket = connect(Number(port), hostname, () => socket.write(`CONNECT ${new URL(s.other.origin).host} HTTP/1.1\r\n\r\n`));
      socket.once('data', (data) => {
        resolve(String(data).split('\r\n')[0]!);
        socket.destroy();
      });
    });
    expect([plain, tunnel]).toEqual([407, 'HTTP/1.1 407 Proxy Authentication Required']);
    expect(s.other.received).toEqual([]);
    await s.close();
  });

  test.each(ATTACKS)('before the lock, %s does reach another origin', async (_name, script) => {
    const s = await setup();
    await attempt(s.page, script(s.other.origin));
    expect(s.other.received.length).toBeGreaterThan(0);
    await s.close();
  });

  test.each(ATTACKS)('after the lock, %s never reaches another origin', async (_name, script) => {
    const s = await setup();
    s.gate.lock([s.allowed.origin]);
    await attempt(s.page, script(s.other.origin));
    expect(s.other.received).toEqual([]);
    await s.close();
  });

  test('a connection opened before the lock is closed by it', async () => {
    const s = await setup();
    await attempt(s.page, `fetch('${s.other.origin}/warm')`);
    s.gate.lock([s.allowed.origin]);
    await attempt(s.page, `fetch('${s.other.origin}/again', { method: 'POST', body: 'secret', mode: 'no-cors' })`);
    expect(s.other.received.map((r) => r.url)).toEqual(['/warm']);
    await s.close();
  });

  test('the allowed origin still answers after the lock', async () => {
    const s = await setup();
    s.gate.lock([s.allowed.origin]);
    await attempt(s.page, post('/pay'));
    expect(s.allowed.received.map((r) => r.body)).toContain('n=secret');
    await s.close();
  });
});
