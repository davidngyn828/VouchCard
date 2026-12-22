/** Money is integer millionths of a US dollar. */
export type Micros = bigint;

export const MAX_MICROS: Micros = 10n ** 18n;

/** The most one micro-payment may be, whatever a mandate allows: the seller's address is the agent's word. */
export const MICRO_CEILING_MICROS: Micros = 1_000_000n;

export function parseMicros(s: string): Micros {
  if (!/^(0|[1-9]\d{0,18})$/.test(s)) throw new RangeError(`invalid amount: ${JSON.stringify(s)}`);
  const value = BigInt(s);
  if (value > MAX_MICROS) throw new RangeError(`amount too large: ${s}`);
  return value;
}

export function formatMicros(m: Micros): string {
  return m.toString();
}
