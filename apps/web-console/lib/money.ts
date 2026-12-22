const AMOUNT = /^(\d{1,12})(?:\.(\d{1,6}))?$/;

/** Dollars as typed to a micro-dollar string, or null if it is anything but a plain amount. */
export function toMicros(dollars: string): string | null {
  const match = AMOUNT.exec(dollars);
  if (!match) return null;
  return (BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0'))).toString();
}

/** A micro-dollar string as dollars, with at least two decimals and nothing rounded away. */
export function toDollars(micros: string): string {
  const value = BigInt(micros);
  const size = value < 0n ? -value : value;
  const fraction = (size % 1_000_000n).toString().padStart(6, '0').replace(/0{1,4}$/, '');
  return `${value < 0n ? '-' : ''}${size / 1_000_000n}.${fraction}`;
}
