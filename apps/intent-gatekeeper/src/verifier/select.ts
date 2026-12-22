import { safeError } from '@vouchcard/unlock-store';
import Anthropic from '@anthropic-ai/sdk';
import { claudeVerifier } from './claude';
import { fakeVerifier } from './fake';
import type { Verdict, Verifier, VerifyInput } from './types';

export function selectVerifier(env: Record<string, string | undefined>): Verifier {
  if (env.VERIFIER === 'fake') {
    if (env.ANTHROPIC_API_KEY || env.NODE_ENV === 'production') {
      throw new Error('VERIFIER=fake approves every cart; it cannot be used with an API key or in production');
    }
    console.warn('VERIFIER=fake: carts are not checked against the mandate objective');
    return fakeVerifier();
  }
  if (env.ANTHROPIC_API_KEY) {
    return claudeVerifier(new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }), env.VERIFIER_MODEL || undefined);
  }
  throw new Error('set ANTHROPIC_API_KEY, or VERIFIER=fake for local development');
}

/** Any error or timeout is a refusal. */
export async function runVerifier(verifier: Verifier, input: VerifyInput, timeoutMs = 5000): Promise<Verdict> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('verifier timed out'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([verifier.verify(input, controller.signal), timeout]);
  } catch (error) {
    console.error('verifier failed:', safeError(error));
    return { verdict: 'MISMATCH', flags: ['VERIFIER_FAILED'], reason: 'the purchase could not be checked' };
  } finally {
    clearTimeout(timer);
  }
}
