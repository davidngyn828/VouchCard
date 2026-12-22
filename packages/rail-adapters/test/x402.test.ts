import { randomBytes } from 'node:crypto';
import { createDb } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, describe, expect, test } from 'vitest';
import { parsePaymentRequired, signPayment, simulatedChain, simulatedSettle, walletAddress } from '../src/index';

const { db, close } = createDb(TEST_APP_URL);
afterAll(close);

const payTo = `0x${'Ab'.repeat(20)}`;
const entry = {
  scheme: 'exact',
  network: 'eip155:84532',
  amount: '4000',
  asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  payTo,
  maxTimeoutSeconds: 60,
  extra: { name: 'USDC', version: '2' },
};
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const decode = (value: string) => JSON.parse(Buffer.from(value, 'base64').toString());
const required = (over: object = {}, top: object = {}) =>
  b64({ x402Version: 2, resource: { url: 'https://api.example/data' }, accepts: [{ ...entry, ...over }], ...top });

const key = generatePrivateKey();
const now = new Date('2027-01-15T12:00:00Z');
const seconds = Math.floor(now.getTime() / 1000);
async function signed(over: object = {}) {
  const terms = parsePaymentRequired(required(over))!;
  const auth = {
    from: walletAddress(key), to: terms.payTo, value: terms.amountMicros,
    validAfter: seconds - 60, validBefore: seconds + 60, nonce: `0x${randomBytes(32).toString('hex')}` as `0x${string}`,
  };
  return { terms, auth, header: await signPayment(key, terms, auth) };
}
const expected = { payTo: payTo.toLowerCase(), amountMicros: 4000n };

describe('x402 terms', () => {
  test('reads a supported entry, lowercasing addresses', () => {
    expect(parsePaymentRequired(required())).toEqual({
      network: 'eip155:84532', asset: entry.asset.toLowerCase(), payTo: payTo.toLowerCase(), amountMicros: 4000n,
      maxTimeoutSeconds: 60, accepted: entry, resource: { url: 'https://api.example/data' },
    });
  });

  test('picks the first supported entry', () => {
    const header = required({}, { accepts: [{ ...entry, network: 'eip155:1' }, { ...entry, amount: '7' }, { ...entry, amount: '8' }] });
    expect(parsePaymentRequired(header)?.amountMicros).toBe(7n);
  });

  test.each<[string, string]>([
    ['version 1', required({}, { x402Version: 1 })],
    ['another scheme', required({ scheme: 'upto' })],
    ['an unknown network', required({ network: 'eip155:8453' })],
    ['an unknown token', required({ asset: `0x${'11'.repeat(20)}` })],
    ['another transfer method', required({ extra: { assetTransferMethod: 'permit2' } })],
    ['amount 0', required({ amount: '0' })],
    ['a negative amount', required({ amount: '-1' })],
    ['a fractional amount', required({ amount: '1.5' })],
    ['an exponent amount', required({ amount: '1e6' })],
    ['a numeric amount', required({ amount: 4000 })],
    ['a 40-digit amount', required({ amount: '9'.repeat(40) })],
    ['a zero timeout', required({ maxTimeoutSeconds: 0 })],
    ['a bad address', required({ payTo: '0x12' })],
    ['no entries', required({}, { accepts: [] })],
    ['bad base64', '%%%'],
    ['not an object', b64([1])],
    ['an enormous header', b64({ x402Version: 2, accepts: [entry], junk: 'x'.repeat(100_000) })],
  ])('refuses %s', (_name, header) => {
    expect(parsePaymentRequired(header)).toBeUndefined();
  });
});

describe('x402 signing and the simulated chain', () => {
  test('a signed header verifies and settles once', async () => {
    const { header, auth } = await signed();
    const query = { network: 'eip155:84532', asset: entry.asset.toLowerCase(), payer: auth.from, nonce: auth.nonce };
    expect(await simulatedChain(db).isUsed(query)).toBe(false);
    expect(decode(header)).toMatchObject({
      x402Version: 2, accepted: entry, resource: { url: 'https://api.example/data' },
      payload: { authorization: { to: expected.payTo, value: '4000' } },
    });
    expect(await simulatedSettle(db, header, expected, now)).toBe(true);
    expect(await simulatedChain(db).isUsed(query)).toBe(true);
    expect(await simulatedSettle(db, header, expected, now)).toBe(false);
  });

  test.each<[string, (a: Record<string, string>) => void, typeof expected]>([
    ['amount', (a) => { a.value = '5000'; }, { ...expected, amountMicros: 5000n }],
    ['recipient', (a) => { a.to = `0x${'cd'.repeat(20)}`; }, { ...expected, payTo: `0x${'cd'.repeat(20)}` }],
  ])('a tampered %s does not settle', async (_name, tamper, want) => {
    const body = decode((await signed()).header);
    tamper(body.payload.authorization);
    expect(await simulatedSettle(db, b64(body), want, now)).toBe(false);
  });

  test('a seller expecting something else, or an expired authorization, does not settle', async () => {
    const { header } = await signed();
    expect(await simulatedSettle(db, header, { ...expected, amountMicros: 4001n }, now)).toBe(false);
    expect(await simulatedSettle(db, header, expected, new Date(now.getTime() + 61_000))).toBe(false);
    expect(await simulatedSettle(db, 'junk', expected, now)).toBe(false);
  });

  test('the signing domain comes from our list, not the terms', async () => {
    const { header } = await signed({ extra: { name: 'Evil', version: '9' } });
    expect(await simulatedSettle(db, header, expected, now)).toBe(true);
  });
});
