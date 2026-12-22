import type { Verdict, Verifier } from './types';

/** For tests and local development only. */
export function fakeVerifier(
  answer: Verdict | (() => Promise<Verdict>) = { verdict: 'MATCH', flags: [], reason: 'fake verifier' },
): Verifier {
  return { verify: async () => (typeof answer === 'function' ? answer() : answer) };
}
