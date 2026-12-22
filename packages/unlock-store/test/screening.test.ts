import { describe, expect, test } from 'vitest';
import { containsCardNumber, safeError } from '../src/index';

describe('card number screening', () => {
  test.each([
    'qty 2 4111 1111 1111 1111',
    'order 12 4111111111111111',
    '4111.1111.1111.1111',
    '4111  1111  1111  1111',
    '4111/1111/1111/1111',
    '4111_1111_1111_1111 exp 12 29',
    'card:4111-1111-1111-1111',
  ])('finds the number in %s', (text) => expect(containsCardNumber(text)).toBe(true));

  test.each(['order 1234567890123456', 'ref 2026 12 22', '7b0c1a52-1111-4111-8111-111111111111', 'tx_7b0c1a52-9d3e-4f21-8a77-0123456789ab'])(
    'accepts %s',
    (text) => expect(containsCardNumber(text)).toBe(false),
  );
});

test('safeError keeps the class and code, never the message', () => {
  const cause = Object.assign(new Error('secret'), { code: '57014' });
  const error = new Error('Failed query: insert\nparams: tok_secret', { cause });
  expect(safeError(error)).toBe('Error 57014');
  expect(safeError('tok_secret')).toBe('unknown error');
});
