import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, test } from 'vitest';
import { isPrivateAddress, RefusedRequest, safeRequest } from '../src/safe-request';

const servers: ReturnType<typeof createServer>[] = [];
afterAll(() => servers.forEach((server) => {
  server.closeAllConnections();
  server.close();
}));

async function local(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { host, url: `http://${host}/`, allowed: { localHosts: [host], timeoutMs: 400 } };
}
const get = { method: 'GET' as const };

describe('requests to addresses an agent chose', () => {
  test.each([
    'http://example.com/', 'ftp://example.com/', 'https://127.0.0.1/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/',
    'https://10.0.0.1/', 'https://192.168.1.1/', 'https://169.254.169.254/', 'https://localhost/', 'https://0.0.0.0/',
    'https://2130706433/', 'https://user:pass@example.com/', 'not a url',
  ])('refuses %s', async (url) => {
    await expect(safeRequest(url, get, { localHosts: [], timeoutMs: 1000 })).rejects.toBeInstanceOf(RefusedRequest);
  });

  test('knows private addresses from public ones', () => {
    for (const address of ['10.1.1.1', '172.16.0.1', '100.64.0.1', '127.0.0.53', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '224.0.0.1',
      '::7f00:1', '::10.0.0.1', '2001:0:4136:e378::1', 'fec0::1', '64:ff9b:1::a00:1']) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) expect(isPrivateAddress(address), address).toBe(false);
  });

  test('a listed host and port is allowed; another port on it is not', async () => {
    const site = await local((_req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('hello'));
    const other = await local((_req, res) => res.end('no'));
    expect(await safeRequest(site.url, get, site.allowed)).toMatchObject({ status: 200, body: 'hello', contentType: 'text/plain' });
    await expect(safeRequest(other.url, get, site.allowed)).rejects.toBeInstanceOf(RefusedRequest);
  });

  test('a redirect is returned, not followed', async () => {
    let hits = 0;
    const site = await local((req, res) => {
      hits++;
      res.writeHead(302, { location: '/elsewhere' }).end();
    });
    expect((await safeRequest(site.url, get, site.allowed)).status).toBe(302);
    expect(hits).toBe(1);
  });

  test.each<[string, RequestListener]>([
    ['too large', (_req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(70_000))],
    ['not text', (_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end('PNG')],
    ['compressed', (_req, res) => res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }).end('zz')],
    ['stalled before answering', () => {}],
    ['never finishing', (_req, res) => void res.writeHead(200, { 'content-type': 'text/plain' }).write('part')],
    ['dripping', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const drip = setInterval(() => res.write('.'), 100);
      res.on('close', () => clearInterval(drip));
    }],
  ])('refuses a response that is %s', async (_name, handler) => {
    const site = await local(handler);
    await expect(safeRequest(site.url, get, site.allowed)).rejects.toBeInstanceOf(RefusedRequest);
  });
});
