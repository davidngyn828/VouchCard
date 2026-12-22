import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { portInUse, supervise } from '../src/processes';
import type { Service } from '../src/settings';

const logDir = mkdtempSync(join(tmpdir(), 'vouch-procs-'));
const running: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const up of running.splice(0)) await up.stop();
});
afterAll(() => rmSync(logDir, { recursive: true }));

const freePort = () => new Promise<number>((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => resolve(port));
  });
});
const node = (name: string, code: string, extra: Partial<Service> = {}): Service =>
  ({ name, cwd: logDir, args: ['-e', code], env: {}, ...extra });
const listen = (port: number) => `require('net').createServer().listen(${port}, '127.0.0.1')`;
const up = async (list: Service[], readyMs?: number) => {
  const started = await supervise(list, { logDir, say: () => {}, readyMs });
  running.push(started);
  return started;
};

describe('running several processes as one', () => {
  test('it is ready once every service answers, and stop ends them all', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const started = await up([node('a', listen(a), { port: a }), node('b', listen(b), { port: b })]);
    expect([await portInUse(a), await portInUse(b)]).toEqual([true, true]);
    await started.stop();
    expect([await portInUse(a), await portInUse(b)]).toEqual([false, false]);
  });

  test('a service with no port is ready when it says so', async () => {
    await up([node('w', `setTimeout(() => console.log('worker ready'), 100); setInterval(() => {}, 1000)`, { readyLine: 'worker ready' })]);
  });

  test('a port already in use is named and nothing is started', async () => {
    const taken = await freePort();
    const holder = createServer().listen(taken, '127.0.0.1');
    await new Promise((resolve) => holder.once('listening', resolve));
    const marker = join(logDir, 'started-a');
    await expect(up([
      node('a', `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`, { readyLine: 'x' }),
      node('b', listen(taken), { port: taken }),
    ])).rejects.toThrow(`port ${taken} (b) is already in use`);
    expect(existsSync(marker)).toBe(false);
    holder.close();
  });

  test('a service that dies at once is named with its log, and the rest are stopped', async () => {
    const [a, b] = [await freePort(), await freePort()];
    await expect(up([
      node('a', listen(a), { port: a }),
      node('b', `console.error('boom'); process.exit(1)`, { port: b }),
    ])).rejects.toThrow(/b did not start:[\s\S]*boom/);
    expect(await portInUse(a)).toBe(false);
  });

  test('a service that dies later is reported', async () => {
    const b = await freePort();
    const started = await up([node('b', `${listen(b)}; setTimeout(() => { console.error('boom'); process.exit(1) }, 400)`, { port: b })]);
    expect(await started.failed).toMatch(/b stopped:[\s\S]*boom/);
  });

  test('one that never answers times out', async () => {
    const port = await freePort();
    await expect(up([node('slow', 'setInterval(() => {}, 1000)', { port })], 500)).rejects.toThrow('slow did not start');
  });

  test('a process that a service started goes with it', async () => {
    const port = await freePort();
    const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(listen(port))}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`;
    const started = await up([node('p', parent, { port })]);
    await started.stop();
    expect(await portInUse(port)).toBe(false);
  });

  test('interrupted while starting, it stops what it started', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const interrupt = new AbortController();
    const starting = supervise(
      [node('a', listen(a), { port: a }), node('slow', 'setInterval(() => {}, 1000)', { port: b })],
      { logDir, say: () => interrupt.abort(), signal: interrupt.signal },
    );
    await expect(starting).rejects.toThrow('interrupted');
    expect(await portInUse(a)).toBe(false);
  });
});
