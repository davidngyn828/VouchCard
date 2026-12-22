/** What a person is asked when setting up their own account. */
import { join } from 'node:path';
import { DEMO_TERMS, type Terms } from '@vouchcard/mcp-server/account';

/** An empty answer takes the fallback. */
export type Ask = (question: string, fallback: string) => Promise<string>;

export const accountDir = (root: string, name: string): string => join(root, '.vouchcard', 'accounts', name);
export const NAME = /^[a-z0-9-]{1,32}$/;

const DOLLARS = /^(\d{1,9})(?:\.(\d{1,6}))?$/;
const micros = (text: string): bigint | undefined => {
  const [, whole, cents = ''] = DOLLARS.exec(text) ?? [];
  return whole === undefined ? undefined : BigInt(whole) * 1_000_000n + BigInt(cents.padEnd(6, '0'));
};
const dollars = (amount: bigint) => String(amount / 1_000_000n);

export async function collectTerms(ask: Ask): Promise<{ name: string; terms: Terms }> {
  /** Ask until the answer can be used. */
  async function until<T>(question: string, fallback: string, read: (text: string) => T | undefined): Promise<T> {
    for (;;) {
      const value = read((await ask(question, fallback)).trim());
      if (value !== undefined) return value;
    }
  }
  const money = (question: string, fallback: bigint, least = 1n) =>
    until(`${question}, in dollars`, dollars(fallback), (text) => {
      const amount = micros(text);
      return amount !== undefined && amount >= least ? amount : undefined;
    });

  const name = await until('Account name (a-z, 0-9 and -)', 'mine', (text) => (NAME.test(text) ? text : undefined));
  const terms: Terms = {
    creditLimit: await money('Credit limit', DEMO_TERMS.creditLimit),
    maxPerTx: await money('Most the agent may spend on one purchase', DEMO_TERMS.maxPerTx),
    dailyLimit: await money('Most in a day', DEMO_TERMS.dailyLimit),
    monthlyCap: await money('Most in a month', DEMO_TERMS.monthlyCap),
    approvalOver: await money('Ask you before any purchase over', DEMO_TERMS.approvalOver, 0n),
    objective: await until('What the agent is buying for', DEMO_TERMS.objective, (text) => (text && text.length <= 500 ? text : undefined)),
  };
  return { name, terms };
}
