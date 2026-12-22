const PROCESSOR_PREFIX = /^(SQ \*|TST\*|PAYPAL \*)\s*/;
const GENERIC = new Set(['STORE', 'SHOP', 'MARKET', 'ONLINE', 'PAYMENT']);
const MIN_TRUNCATED = 12;

const words = (name: string) =>
  name.toUpperCase().trim().replace(PROCESSOR_PREFIX, '').split(/[^A-Z0-9]+/).filter(Boolean);

export const normalizeMerchant = (name: string): string => words(name).join('');

export function isAcceptableMerchant(name: string): boolean {
  const normalized = normalizeMerchant(name);
  return normalized.length >= 4 && !GENERIC.has(normalized);
}

/** Whole leading words of the card descriptor must spell the cleared name, unless the network cut it off. */
export function merchantMatches(cleared: string, descriptor: string): boolean {
  if (!cleared) return false;
  let leading = '';
  for (const word of words(descriptor)) {
    leading += word;
    if (leading === cleared) return true;
  }
  return leading.length >= MIN_TRUNCATED && cleared.startsWith(leading);
}

const luhn = (digits: string) =>
  [...digits].reverse().reduce((sum, ch, i) => {
    const n = Number(ch) * (i % 2 ? 2 : 1);
    return sum + (n > 9 ? n - 9 : n);
  }, 0) % 10 === 0;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * True if the text holds something that could be a card number. Digit groups split by
 * punctuation or spaces are tried in every consecutive combination, so a neighbouring
 * number cannot hide one.
 */
export function containsCardNumber(text: string): boolean {
  return (text.replace(UUID, ' x ').match(/\d+(?:[\s._/-]+\d+)*/g) ?? []).some((run) => {
    const groups = run.match(/\d+/g)!;
    return groups.some((_, start) => {
      let digits = '';
      for (const group of groups.slice(start)) {
        digits += group;
        if (digits.length > 19) return false;
        if (digits.length >= 13 && luhn(digits)) return true;
      }
      return false;
    });
  });
}
