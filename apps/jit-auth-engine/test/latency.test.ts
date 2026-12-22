import { expect, test } from 'vitest';
import { world } from './helpers';

const p99 = (times: number[]) => [...times].sort((a, b) => a - b)[Math.ceil(times.length * 0.99) - 1]!;

test('p99 under 100 ms over 200 sequential authorizations', async () => {
  const w = await world();
  const run = async (token: string) => {
    const body = w.payload(token, 100);
    const start = performance.now();
    const answer = await w.auth(body);
    const elapsed = performance.now() - start;
    expect(answer.result).toBe('APPROVED');
    return elapsed;
  };
  const prepare = async (n: number) => {
    const tokens: string[] = [];
    for (let i = 0; i < n; i++) tokens.push((await w.cleared()).token);
    return tokens;
  };

  const sequential: number[] = [];
  for (const token of await prepare(200)) sequential.push(await run(token));
  const concurrent = await Promise.all((await prepare(20)).map(run));
  console.log(`p99 sequential ${p99(sequential).toFixed(1)} ms, 20 concurrent ${p99(concurrent).toFixed(1)} ms`);
  expect(p99(sequential)).toBeLessThan(100);
}, 120_000);
