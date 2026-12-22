import { payments } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { db, odd } from './helpers';

const withheld: Parameters<typeof odd>[0] = (header, res) => void res.writeHead(200).end(header);
const broken: Parameters<typeof odd>[0] = (_header, res) => void res.writeHead(500).end('oops');
const nothing = {
  status: 'failed', mayBeCharged: false,
  message: 'this payment was given up and nothing was charged; to try again, use a new purchaseId',
};

/** A purchase the agent was told it may have been charged for. */
async function unsure(seller = withheld, options: Parameters<typeof odd>[1] = {}) {
  const w = await odd(seller, options);
  const buy = async () => (await w.tool('pay_x402_resource', w.input)).data;
  const first = await buy();
  expect(first).toMatchObject({ status: 'failed', mayBeCharged: true });
  const becomes = (state: 'FREED' | 'PAID') => db.update(payments).set({ state }).where(eq(payments.orgId, w.orgId));
  return { ...w, buy, first, becomes };
}

/** Counts what is asked of the payment service, and can stop it answering after the first time. */
function paymentCalls(answering = Infinity) {
  const seen = { count: 0 };
  const fetchFn: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/v1/payments') && ++seen.count > answering) throw new Error('down');
    return fetch(url, init);
  };
  return { seen, fetch: fetchFn };
}

describe('an answer of "may be charged"', () => {
  test.each([['a withheld answer', withheld], ['a failing seller', broken]])(
    'once the money is given back, after %s, the agent is told nothing was charged', async (_name, seller) => {
      const w = await unsure(seller);
      await w.becomes('FREED');
      expect(await w.buy()).toEqual(nothing);
      expect(await w.buy()).toEqual(nothing);
    });

  test.each([['a withheld answer', withheld], ['a failing seller', broken]])(
    'once it is billed, after %s, the agent is told it was charged', async (_name, seller) => {
      const w = await unsure(seller);
      await w.becomes('PAID');
      for (const answer of [await w.buy(), await w.buy()]) {
        expect(answer).toMatchObject({ status: 'failed', charged: true });
        // Billed is certain, so nothing about it still reads as a maybe.
        expect(answer).not.toHaveProperty('mayBeCharged');
        expect(answer.message).toMatch(/^you were charged for this: (?!you were)/);
      }
    });

  test('while still undecided the answer stands', async () => {
    const w = await unsure();
    expect(await w.buy()).toEqual(w.first);
  });

  test('if the payment service cannot be asked the earlier answer stands', async () => {
    const service = paymentCalls(1);
    const w = await unsure(withheld, { fetch: service.fetch });
    await w.becomes('FREED');
    expect(await w.buy()).toEqual(w.first);
    expect(service.seen.count).toBe(2);
  });

  test('a paid purchase is not asked about again', async () => {
    const service = paymentCalls();
    const w = await odd((_header, res) => void res.writeHead(200, { 'content-type': 'text/plain' }).end('data'), { fetch: service.fetch });
    expect((await w.tool('pay_x402_resource', w.input)).data).toMatchObject({ status: 'paid' });
    await w.tool('pay_x402_resource', w.input);
    expect(service.seen.count).toBe(1);
  });
});
