import { expect, test, vi } from 'vitest';
import { buildPrompt, selectVerifier, type VerifyInput } from '../src/verifier';
import { usd, world } from './helpers';

test('a card number as the invoice hash is refused', async () => {
  const w = await world();
  const res = await w.clear(w.request(400, { invoiceHash: '4111111111111111' }));
  expect(res.statusCode).toBe(400);
});

test('a failure does not log the error message', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const w = await world();
  w.verifier.answer = () => Promise.reject(new Error('params: tok_secret Monitor'));
  await w.clear();
  const logged = log.mock.calls.flat().join(' ');
  log.mockRestore();
  expect(logged).toContain('verifier failed');
  expect(logged).not.toContain('tok_secret');
});

test('the fake verifier is refused next to a real key or in production', () => {
  expect(() => selectVerifier({ VERIFIER: 'fake', ANTHROPIC_API_KEY: 'k' })).toThrow(/fake/);
  expect(() => selectVerifier({ VERIFIER: 'fake', NODE_ENV: 'production' })).toThrow(/fake/);
});

test('using the fake verifier warns', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  selectVerifier({ VERIFIER: 'fake' });
  expect(warn.mock.calls.flat().join(' ')).toMatch(/not checked/);
  warn.mockRestore();
});

test('the model is told the tax, shipping and total', () => {
  const input: VerifyInput = {
    objective: 'o', merchant: { name: 'Acme', url: 'u' }, cart: [],
    tax: '1000000', shipping: usd(900), total: usd(901),
  };
  const { user } = buildPrompt(input);
  for (const value of ['1000000', usd(900), usd(901)]) expect(user).toContain(value);
});
