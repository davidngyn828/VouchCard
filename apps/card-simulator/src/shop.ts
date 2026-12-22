import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';

export type ShopOptions = { chargeUrl: string; name?: string; mcc?: string };

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (body: string) => `<!doctype html><meta charset="utf-8"><title>Demo shop</title>${body}`;

/** The cart is the total in the address: enough for a demo, and a link identifies it. */
const price = z.string().regex(/^\d{1,7}\.\d{2}$/);
const cents = (total: string) => Number(total.replace('.', ''));

/** A shop for trying checkout against: a card form and a token endpoint, both charging the simulator. */
export function buildShop(options: ShopOptions): FastifyInstance {
  const merchant = { descriptor: options.name ?? 'ACME SUPPLIES', mcc: options.mcc ?? '5734' };
  const app = Fastify({ bodyLimit: 4 * 1024 });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });
  app.setErrorHandler((error, _request, reply) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    reply.status(status).send({ error: status >= 500 ? 'internal error' : 'invalid request' });
  });

  const charge = async (total: string, paying: object): Promise<'APPROVED' | 'DECLINED'> => {
    const response = await fetch(options.chargeUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ ...paying, amountCents: cents(total), merchant }),
    });
    return ((await response.json()) as { result: string }).result === 'APPROVED' ? 'APPROVED' : 'DECLINED';
  };

  app.get('/checkout', async (request, reply) => {
    const total = price.safeParse((request.query as { total?: unknown }).total);
    reply.type('text/html');
    if (!total.success) return reply.status(400).send(page('<p>No such cart.</p>'));
    return page(`
      <h1>${escape(merchant.descriptor)}</h1>
      <p>Total: <span itemprop="totalPrice" content="${total.data}">$${total.data}</span>
        <meta itemprop="priceCurrency" content="USD"></p>
      <form method="post" action="/checkout/pay">
        <input type="hidden" name="total" value="${total.data}">
        <label>Card number <input name="number" autocomplete="cc-number"></label>
        <label>Expiry (MM/YY) <input name="expiry" autocomplete="cc-exp"></label>
        <label>Security code <input name="cvc" autocomplete="cc-csc"></label>
        <button type="submit">Pay</button>
      </form>`);
  });

  app.post('/checkout/pay', async (request, reply) => {
    const parsed = z.object({ total: price, number: z.string(), expiry: z.string(), cvc: z.string() }).safeParse(request.body);
    reply.type('text/html');
    if (!parsed.success) return reply.status(400).send(page('<p>Incomplete.</p>'));
    const { total, ...card } = parsed.data;
    return page(`<p>${(await charge(total, { card })) === 'APPROVED' ? 'Paid' : 'Declined'}</p>`);
  });

  app.post('/token-checkout', async (request, reply) => {
    const total = price.safeParse((request.query as { total?: unknown }).total);
    const body = z.strictObject({ cardToken: z.string() }).safeParse(request.body);
    if (!total.success || !body.success) return reply.status(400).send({ error: 'invalid request' });
    return { result: await charge(total.data, { cardToken: body.data.cardToken }) };
  });

  return app;
}
