import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Db } from '@vouchcard/db';
import { simulatedSettle } from '@vouchcard/rail-adapters';

/**
 * A paid API for local runs. `/data` costs `priceMicros`; it asks with a 402 and accepts payment the way
 * a facilitator would, on the simulated chain.
 */
export async function startSeller(db: Db, options: { port: number; priceMicros: bigint; payTo: string }) {
  const { port, priceMicros, payTo } = options;
  const required = Buffer.from(JSON.stringify({
    x402Version: 2,
    resource: { url: 'http://127.0.0.1/data' },
    accepts: [{
      scheme: 'exact', network: 'eip155:84532', amount: String(priceMicros), payTo,
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' },
    }],
  })).toString('base64');

  const server = createServer((request, response) => {
    void (async () => {
      const send = (status: number, body: object, headers: Record<string, string> = {}) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(JSON.stringify(body));
      };
      if (request.url !== '/data') return send(404, { error: 'not found' });
      const header = request.headers['payment-signature'];
      if (typeof header === 'string' && (await simulatedSettle(db, header, { payTo, amountMicros: priceMicros }, new Date()))) {
        return send(200, { data: 'the paid answer' });
      }
      send(402, { error: 'payment required' }, { 'payment-required': required });
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/data`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
