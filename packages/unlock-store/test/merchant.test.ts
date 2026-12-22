import { describe, expect, test } from 'vitest';
import { isAcceptableMerchant, merchantMatches, normalizeMerchant } from '../src/index';

describe('merchant names', () => {
  test.each([
    ['Amazon', 'AMAZON MKTPL*2X4', true],
    ['Best Buy', 'BEST BUY #123', true],
    ['Blue Bottle Coffee', 'SQ *BLUE BOTTLE COFFEE', true],
    ['United Airlines Holdings', 'UNITED AIRLINES HOLD', true],
    ['Shell', 'SHELLFISH HOUSE', false],
    ['Best Buy', 'BEST WESTERN', false],
    ['Amazon Web Services', 'AMAZON', false],
  ])('%s vs %s -> %s', (cleared, descriptor, expected) => {
    expect(merchantMatches(normalizeMerchant(cleared), descriptor)).toBe(expected);
  });

  test('generic and short names are not acceptable', () => {
    for (const name of ['Store', 'SHOP', 'market', 'Online', 'Payment', 'ABC', '***']) {
      expect(isAcceptableMerchant(name), name).toBe(false);
    }
    expect(isAcceptableMerchant('Acme Supplies')).toBe(true);
  });
});
