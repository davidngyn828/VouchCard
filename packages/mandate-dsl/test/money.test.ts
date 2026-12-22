import { expect, test } from 'vitest';
import { formatMicros, parseMicros } from '../src/index';

test('parses and formats micros', () => {
  expect(parseMicros('4000')).toBe(4000n); // $0.004
  expect(formatMicros(1_000_000n)).toBe('1000000');
  for (const bad of ['1.5', '-1', '1e6', '', ' 1', '01', '1000000000000000001'])
    expect(() => parseMicros(bad)).toThrow(RangeError);
});
