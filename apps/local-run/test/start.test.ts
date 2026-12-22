import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { portInUse } from '../src/processes';
import { start } from '../src/start';
import { testPorts } from './ports';

const root = fileURLToPath(new URL('../../..', import.meta.url));
let temporal: TestWorkflowEnvironment;
beforeAll(async () => {
  temporal = await TestWorkflowEnvironment.createLocal();
});
afterAll(() => temporal.teardown());

const composed: string[][] = [];
const said: string[] = [];
const options = () => ({
  env: { ...process.env, TEMPORAL_ADDRESS: temporal.address, NEXT_DIST_DIR: '.next-test', ANTHROPIC_API_KEY: '' },
  root, ports: testPorts, say: (line: string) => void said.push(line),
  compose: async (args: string[]) => void composed.push(args),
});
const listening = async () => {
  const found = [];
  for (const [name, port] of Object.entries(testPorts)) if (await portInUse(port)) found.push(name);
  return found;
};

describe('starting everything', { timeout: 300_000 }, () => {
  test('everything starts and answers, and stop leaves nothing listening', async () => {
    const up = await start(options());
    try {
      expect(await listening()).toEqual(Object.keys(testPorts));
      expect((await fetch(`http://127.0.0.1:${testPorts.console}/`)).status).toBe(200);
      expect(said.join('\n')).toContain('ready  worker');
      expect(said.join('\n')).toContain('the fake one');
    } finally {
      await up.stop();
    }
    expect(await listening()).toEqual([]);
    expect(composed).toEqual([]);
  });

  test('a missing browser is named before anything starts', async () => {
    await expect(start({ ...options(), browserPath: () => '/nowhere' })).rejects.toThrow('playwright install chromium');
    expect(await listening()).toEqual([]);
  });

  test('interrupted while starting, it stops what it started', async () => {
    const interrupt = new AbortController();
    const starting = start({ ...options(), signal: interrupt.signal, say: (line) => void (line.startsWith('ready') && interrupt.abort()) });
    await expect(starting).rejects.toThrow('interrupted');
    expect(await listening()).toEqual([]);
  });

  test('interrupted while the databases start, those it started are stopped', async () => {
    const interrupt = new AbortController();
    const calls: string[][] = [];
    const starting = start({
      ...options(), signal: interrupt.signal, env: { ...options().env, TEMPORAL_ADDRESS: '127.0.0.1:7233' },
      // Temporal is not running here, so this asks for it and is interrupted while waiting.
      compose: async (args) => {
        calls.push(args);
        if (args[0] === 'up') interrupt.abort();
      },
    });
    await expect(starting).rejects.toThrow('interrupted');
    expect(calls).toEqual([['up', '-d', '--wait', 'temporal'], ['stop', 'temporal']]);
  });
});
