import { describe, expect, test } from 'vitest';
import { ensureDatabases } from '../src/databases';

const settings = {
  DATABASE_ADMIN_URL: 'postgres://o:p@127.0.0.1:54329/vouchcard', REDIS_URL: 'redis://127.0.0.1:63799', TEMPORAL_ADDRESS: '127.0.0.1:7233',
};

/** A Docker stand-in: after `up`, everything it was asked for answers. */
function machine(answering: number[]) {
  const up = new Set(answering);
  const calls: string[][] = [];
  const ports: Record<string, number> = { postgres: 54329, redis: 63799, temporal: 7233 };
  return {
    calls,
    compose: async (args: string[]) => {
      calls.push(args);
      if (args[0] === 'up') for (const name of args.slice(3)) up.add(ports[name]!);
    },
    reachable: async (_host: string, port: number) => up.has(port),
  };
}

describe('the databases', () => {
  test('what already answers is neither started nor stopped', async () => {
    const m = machine([54329, 63799, 7233]);
    const found = await ensureDatabases(settings, m);
    await found.stop();
    expect(m.calls).toEqual([]);
  });

  test('only what was missing is started, and only that is stopped', async () => {
    const m = machine([54329]);
    const found = await ensureDatabases(settings, m);
    expect(found.started).toEqual(['redis', 'temporal']);
    await found.stop();
    expect(m.calls).toEqual([['up', '-d', '--wait', 'redis', 'temporal'], ['stop', 'redis', 'temporal']]);
  });

  test('an address of your own that does not answer is an error, not a reason to start Docker', async () => {
    const m = machine([54329]);
    await expect(ensureDatabases({ ...settings, REDIS_URL: 'redis://127.0.0.1:1111' }, m)).rejects.toThrow('127.0.0.1:1111');
    expect(m.calls).toEqual([]);
  });

  test('a start that fails still stops what it had started', async () => {
    const m = machine([]);
    const compose = async (args: string[]) => {
      m.calls.push(args);
      if (args[0] === 'up') throw new Error('no Docker here');
    };
    await expect(ensureDatabases(settings, { compose, reachable: m.reachable })).rejects.toThrow('no Docker here');
    expect(m.calls.at(-1)).toEqual(['stop', 'postgres', 'redis', 'temporal']);
  });
});
