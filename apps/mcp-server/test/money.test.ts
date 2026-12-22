import { expect, test } from 'vitest';
import { formatDollars, parseDollars } from '../src/money';

test('dollar strings convert exactly, and anything else is refused', () => {
  expect(parseDollars('12.34')).toBe(12_340_000n);
  expect(parseDollars('0.004')).toBe(4_000n);
  expect(parseDollars('0')).toBe(0n);
  expect(parseDollars('999999999999.999999')).toBe(999_999_999_999_999_999n);
  for (const bad of ['$12', '1,200', '1e3', '0.0000001', '-1', '01', '', ' 1', '1.', '.5']) {
    expect(() => parseDollars(bad), bad).toThrow(RangeError);
  }
  expect(formatDollars(12_340_000n)).toBe('12.34');
  expect(formatDollars(12_000_000n)).toBe('12.00');
  expect(formatDollars(4_000n)).toBe('0.004');
  expect(formatDollars(0n)).toBe('0.00');
});
