import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { TEST_PROXY_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { afterAll, expect, test } from 'vitest';
import { world } from './helpers';

const app = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const children: ReturnType<typeof spawn>[] = [];
// SIGTERM, which `tsx` passes on to the server: a forced kill would leave the server behind.
afterAll(() => children.forEach((child) => child.kill('SIGTERM')));

// The test runner and `tsx` compile differently, and code sent into the page has to work under both.
test('the server as it is really started fills a page, and stops when told to', async () => {
  const w = await world();
  const port = 40_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(app('node_modules/.bin/tsx'), [app('src/server.ts')], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), PROXY_DATABASE_URL: TEST_PROXY_URL, REDIS_URL: TEST_REDIS_URL,
      CARD_REVEAL_SECRET: w.revealSecret, CARD_ISSUER_URL: w.issuerUrl, PROXY_SHOPS: w.shop,
    },
    stdio: 'ignore',
  });
  children.push(child);
  const url = `http://127.0.0.1:${port}`;
  await expect.poll(() => fetch(url).then((r) => r.status, () => 0), { timeout: 10_000 }).toBe(404);

  const result = await w.pay(await w.clear(60), `${w.shop}/checkout?total=60.00`, 'autofill', url);
  expect(result).toEqual({ status: 'paid' });

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await expect.poll(() => fetch(url).then(() => 'listening', () => 'gone'), { timeout: 5000 }).toBe('gone');
  await exited;
});
