import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { payments } from '@vouchcard/db';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { startSeller } from '../demo/seller';
import { serverFactory } from '../src/app';
import { connect, connectTo, db, world } from './helpers';

const closers: (() => unknown)[] = [];
afterAll(async () => {
  for (const close of closers) await close();
});

const address = () => `0x${randomBytes(20).toString('hex')}`;

/** A world whose server may reach one local seller. */
async function shop(options: Parameters<typeof world>[0] & { price?: bigint } = {}) {
  const seller = await startSeller(db, { port: 0, priceMicros: options.price ?? 4_000n, payTo: address() });
  closers.push(seller.close);
  const w = await world({ ...options, config: { localHosts: [new URL(seller.url).host] } });
  const input = (over: object = {}) => ({ purchaseId: randomUUID(), mandateId: w.mandateId, url: seller.url, ...over });
  return { ...w, seller, input };
}

/** A seller written for one test: asks for payment, then does `paid` with the signed request. */
async function odd(paid: (header: string, res: Parameters<RequestListener>[1]) => void, options: Parameters<typeof world>[0] = {}) {
  const good = await startSeller(db, { port: 0, priceMicros: 4_000n, payTo: address() });
  closers.push(good.close);
  const required = (await fetch(good.url)).headers.get('payment-required')!;
  const headers: string[] = [];
  const server = createServer((req, res) => {
    const header = req.headers['payment-signature'];
    if (typeof header !== 'string') return void res.writeHead(402, { 'payment-required': required }).end();
    headers.push(header);
    paid(header, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const w = await world({ ...options, config: { localHosts: [host] } });
  const input = { purchaseId: randomUUID(), mandateId: w.mandateId, url: `http://${host}/data` };
  return { ...w, input, headers };
}

describe('paying for a resource', () => {
  test('pays a 402 and returns the content and amount', async () => {
    const w = await shop();
    expect((await w.tool('pay_x402_resource', w.input())).data).toEqual({
      status: 'paid', amount: '0.004', httpStatus: 200, contentType: 'application/json', untrustedContent: '{"data":"the paid answer"}',
    });
    expect(await w.paid()).toHaveLength(1);
  });

  test('a free resource costs nothing; a missing one fails without charge', async () => {
    const w = await shop();
    const free = await odd(() => {});
    const site = createServer((req, res) => void res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/plain' }).end('open'));
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    closers.push(() => site.close());
    const host = `127.0.0.1:${(site.address() as AddressInfo).port}`;
    const { tool } = await connect({ ...w.config, localHosts: [host] });
    expect((await tool('pay_x402_resource', w.input({ url: `http://${host}/` }))).data)
      .toEqual({ status: 'free', httpStatus: 200, contentType: 'text/plain', untrustedContent: 'open' });
    expect((await tool('pay_x402_resource', w.input({ url: `http://${host}/x` }))).data)
      .toMatchObject({ status: 'failed', mayBeCharged: false });
    expect(await w.paid()).toEqual([]);
    expect(free.headers).toEqual([]);
  });

  test.each([
    ['OVER_CEILING', { price: 1_000_001n }],
    ['OVER_PER_TX', { mandate: { max_per_tx: '1000' } }],
    ['INSUFFICIENT_CREDIT', { limit: 1_000n }],
    ['NEEDS_APPROVAL', { mandate: { escalation: { amount_over: '1000' } } }],
  ])('a refusal for %s gives the reason and sends no payment', async (reason, options) => {
    const w = await shop(options);
    const input = w.input();
    const result = await w.tool('pay_x402_resource', input);
    expect(result.data).toMatchObject({ status: 'refused', reasons: expect.arrayContaining([reason]) });
    expect((await w.tool('pay_x402_resource', input)).data).toEqual(result.data);
    expect(await w.paid()).toMatchObject([{ state: 'REFUSED' }]);
  });

  test('repeating a purchaseId returns the same result without paying again', async () => {
    const w = await shop();
    const input = w.input();
    const first = await w.tool('pay_x402_resource', input);
    expect((await w.tool('pay_x402_resource', input)).data).toEqual(first.data);
    expect(await w.paid()).toHaveLength(1);
  });

  test('a new server object in the same process still knows what was bought', async () => {
    const w = await shop();
    const make = serverFactory(w.config);
    const input = w.input();
    const first = await connectTo(make());
    const bought = await first.tool('pay_x402_resource', input);
    await first.client.close();
    const second = await connectTo(make());
    expect((await second.tool('pay_x402_resource', input)).data).toEqual(bought.data);
    expect(bought.data.status).toBe('paid');
    expect(await w.paid()).toHaveLength(1);
  });

  test('ten calls at once pay once', async () => {
    const w = await shop();
    const input = w.input();
    const results = await Promise.all(Array.from({ length: 10 }, () => w.tool('pay_x402_resource', input)));
    expect(new Set(results.map((r) => r.text)).size).toBe(1);
    expect(results[0]!.data.status).toBe('paid');
    expect(await w.paid()).toHaveLength(1);
  });

  test('one purchaseId for two different requests: one goes ahead, the other is refused', async () => {
    const w = await shop();
    const input = w.input();
    const [a, b] = await Promise.all([
      w.tool('pay_x402_resource', input),
      w.tool('pay_x402_resource', { ...input, method: 'POST', body: 'x' }),
    ]);
    expect(a.data.status).toBe('paid');
    expect(b).toMatchObject({ isError: true, data: { error: expect.stringContaining('already used') } });
    expect((await w.tool('pay_x402_resource', { ...input, url: `${input.url}?other` })).isError).toBe(true);
    expect(await w.paid()).toHaveLength(1);
  });

  test('a lost answer from the payment service is retried with the same payment', async () => {
    const real = globalThis.fetch;
    let drop = true;
    const w = await shop({
      fetch: async (url, init) => {
        const response = await real(url, init);
        if (drop && String(url).endsWith('/v1/payments')) {
          drop = false;
          throw new Error('connection reset');
        }
        return response;
      },
    });
    const input = w.input();
    expect(await w.tool('pay_x402_resource', input)).toMatchObject({ isError: true, data: { retrySafe: true } });
    expect((await w.tool('pay_x402_resource', input)).data.status).toBe('paid');
    expect(await w.paid()).toHaveLength(1);
  });

  test('a payment given up by the service says nothing was charged and a new purchaseId is needed', async () => {
    const real = globalThis.fetch;
    let drop = true;
    const w = await shop({
      fetch: async (url, init) => {
        const response = await real(url, init);
        if (drop && String(url).endsWith('/v1/payments')) {
          drop = false;
          throw new Error('connection reset');
        }
        return response;
      },
    });
    const input = w.input();
    await w.tool('pay_x402_resource', input);
    const [row] = await w.paid();
    await db.update(payments).set({ state: 'FREED' }).where(eq(payments.id, row!.id));
    expect((await w.tool('pay_x402_resource', input)).data).toEqual({
      status: 'failed', mayBeCharged: false, message: expect.stringContaining('new purchaseId'),
    });
  });

  test('after a restart a reused purchaseId does not pay twice', async () => {
    const w = await shop();
    const input = w.input();
    await w.tool('pay_x402_resource', input);
    const { tool } = await connect(w.config);
    expect((await tool('pay_x402_resource', input)).data).toMatchObject({ status: 'failed', mayBeCharged: true });
    expect(await w.paid()).toHaveLength(1);
  });

  test.each<[string, (res: Parameters<RequestListener>[1]) => void]>([
    ['an error', (res) => void res.writeHead(500, { 'content-type': 'text/plain' }).end('boom')],
    ['a second 402', (res) => void res.writeHead(402, { 'content-type': 'text/plain' }).end('again')],
    ['silence', () => {}],
  ])('a seller answering a payment with %s: may be charged, and a retry resends the same payment', async (_name, answer) => {
    let calls = 0;
    const w = await odd((_header, res) => {
      if (calls++ === 0) return answer(res);
      res.writeHead(200, { 'content-type': 'text/plain' }).end('at last');
    });
    expect((await w.tool('pay_x402_resource', w.input)).data).toMatchObject({ status: 'failed', mayBeCharged: true });
    expect((await w.tool('pay_x402_resource', w.input)).data).toMatchObject({ status: 'paid', untrustedContent: 'at last' });
    expect(w.headers).toHaveLength(2);
    expect(w.headers[1]).toBe(w.headers[0]);
    expect(await w.paid()).toHaveLength(1);
  }, 40_000);

  test.each<[string, string, string]>([
    ['not text', 'image/png', 'PNG'],
    ['too large', 'text/plain', 'x'.repeat(70_000)],
  ])('a paid answer that is %s says why, and is not asked for again', async (reason, type, body) => {
    const w = await odd((_header, res) => void res.writeHead(200, { 'content-type': type }).end(body));
    const first = await w.tool('pay_x402_resource', w.input);
    expect(first.data).toMatchObject({ status: 'failed', mayBeCharged: true, message: expect.stringContaining(reason) });
    expect((await w.tool('pay_x402_resource', w.input)).data).toEqual(first.data);
    expect(w.headers).toHaveLength(1);
  });

  test.each([
    ['the header', (header: string) => header],
    ['its signature', (header: string) => JSON.parse(Buffer.from(header, 'base64').toString()).payload.signature.slice(2)],
  ])('a response echoing %s is withheld, and nothing secret is shown or logged', async (_name, leak) => {
    const lines: unknown[] = [];
    const spies = (['log', 'error', 'warn'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args)));
    const w = await odd((header, res) => void res.writeHead(200, { 'content-type': 'text/plain' }).end(`you sent ${leak(header)}`));
    const result = await w.tool('pay_x402_resource', w.input);
    spies.forEach((spy) => spy.mockRestore());
    expect(result.data).toMatchObject({ status: 'failed', mayBeCharged: true, message: expect.stringContaining('withheld') });
    expect(JSON.stringify([w.results, lines])).not.toContain(leak(w.headers[0]!));
  });

  test('a private address is refused before anything is asked or paid', async () => {
    const w = await shop();
    const result = await w.tool('pay_x402_resource', w.input({ url: 'https://10.0.0.1/data' }));
    expect(result).toMatchObject({ isError: true, data: { retrySafe: false } });
    expect(await w.paid()).toEqual([]);
  });
});
