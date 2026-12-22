import { randomInt, timingSafeEqual } from 'node:crypto';

export type Card = { number: string; expiry: string /* MM/YY */; cvc: string };

/** The Luhn digit that completes `digits`. */
function check(digits: string): string {
  let sum = 0;
  [...digits].reverse().forEach((digit, i) => {
    const n = Number(digit) * (i % 2 === 0 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  });
  return String((10 - (sum % 10)) % 10);
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Test cards, held in memory only: nothing here is ever written anywhere. */
export function cardVault(cvc = () => String(randomInt(1000)).padStart(3, '0')) {
  const byToken = new Map<string, Card>();
  const byNumber = new Map<string, string>();
  return {
    issue(token: string): Card {
      let card = byToken.get(token);
      if (!card) {
        // 999999 belongs to no card network.
        let digits: string;
        do digits = `999999${String(randomInt(1_000_000_000)).padStart(9, '0')}`;
        while (byNumber.has(digits + check(digits)));
        card = { number: digits + check(digits), expiry: `12/${(new Date().getFullYear() + 3) % 100}`, cvc: cvc() };
        byToken.set(token, card);
        byNumber.set(card.number, token);
      }
      return card;
    },
    /** The token of the card these details belong to. */
    tokenFor(given: Card): string | undefined {
      const token = byNumber.get(given.number);
      const card = token === undefined ? undefined : byToken.get(token)!;
      return card && same(card.expiry, given.expiry) && same(card.cvc, given.cvc) ? token : undefined;
    },
  };
}
