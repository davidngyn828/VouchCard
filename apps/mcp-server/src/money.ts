/** Dollar strings as agents read and write them, converted exactly to micro-dollars. */
export const DOLLARS = /^(0|[1-9]\d{0,11})(\.\d{1,6})?$/;

export function parseDollars(text: string): bigint {
  const match = DOLLARS.exec(text);
  if (!match) throw new RangeError('expected dollars such as "12.34", with at most six decimal places');
  return BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? '.').slice(1).padEnd(6, '0'));
}

/** At least two decimals, and no further trailing zeros. */
export function formatDollars(micros: bigint): string {
  const fraction = String(micros % 1_000_000n).padStart(6, '0').replace(/0{1,4}$/, '');
  return `${micros / 1_000_000n}.${fraction}`;
}
