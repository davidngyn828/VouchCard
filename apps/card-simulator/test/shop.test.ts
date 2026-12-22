import { afterAll, describe, expect, test } from 'vitest';
import { buildShop } from '../src/shop';
import { listen, world } from './helpers';

async function shop() {
  const w = await world();
  const app = buildShop({ chargeUrl: `${await listen(w.simulator)}/charges` });
  return { w, app };
}

describe('the demo shop', () => {
  test('marks its total and card fields the standard way', async () => {
    const { app } = await shop();
    const html = (await app.inject('/checkout?total=60.00')).body;
    expect(html).toContain('itemprop="totalPrice" content="60.00"');
    expect(html).toContain('itemprop="priceCurrency" content="USD"');
    expect(html.match(/<form /g)).toHaveLength(1);
    expect(html).toContain('action="/checkout/pay"');
    for (const hint of ['cc-number', 'cc-exp', 'cc-csc']) expect(html).toContain(`autocomplete="${hint}"`);
    expect(html).toContain('<button type="submit">');
  });

  test('charges what the card form sends', async () => {
    const { w, app } = await shop();
    const { token } = await w.cleared();
    const card = (await w.reveal(token)).json();
    const res = await app.inject({
      method: 'POST', url: '/checkout/pay', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ total: '60.00', ...card }).toString(),
    });
    expect(res.body).toContain('Paid');
    expect(await w.txRows()).toMatchObject([{ state: 'AUTHORIZED', amountMicros: 60_000_000n, merchantDescriptor: 'ACME SUPPLIES' }]);
  });

  test('charges a token sent to its token checkout', async () => {
    const { w, app } = await shop();
    const { token } = await w.cleared();
    const res = await app.inject({ method: 'POST', url: '/token-checkout?total=60.00', payload: { cardToken: token } });
    expect(res.json()).toEqual({ result: 'APPROVED' });
    expect(await w.txRows()).toMatchObject([{ amountMicros: 60_000_000n }]);
  });

  test.each(['', '60', '60.001', '-1.00', '1e3', '<b>', '12345678.00'])('refuses the total %j and charges nothing', async (total) => {
    const { w, app } = await shop();
    const { token } = await w.cleared();
    const query = `?total=${encodeURIComponent(total)}`;
    expect((await app.inject(`/checkout${query}`)).statusCode).toBe(400);
    const res = await app.inject({ method: 'POST', url: `/token-checkout${query}`, payload: { cardToken: token } });
    expect(res.statusCode).toBe(400);
    expect(await w.txRows()).toEqual([]);
  });
});
