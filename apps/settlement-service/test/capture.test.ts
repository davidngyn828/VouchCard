import { cardEvents } from '@vouchcard/db';
import { signWebhook } from '@vouchcard/rail-adapters';
import { describe, expect, test } from 'vitest';
import type { Deps } from '../src/app';
import { world } from './helpers';

const posted = (...flags: string[]) => ({ status: 200, outcome: 'POSTED', flags });

describe('captures', () => {
  test('a capture moves the hold to receivables', async () => {
    const w = await world();
    const a = await w.authorized();
    expect(await w.send(w.capture(a, a.txId, 100))).toEqual(posted());
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
  });

  test('a partial capture then a final capture releases the rest', async () => {
    const w = await world();
    const a = await w.authorized();
    await w.send(w.capture(a, a.txId, 30, { final: false }));
    expect(await w.balances()).toEqual({ held: 70n, owed: 30n });
    await w.send(w.capture(a, a.txId, 50));
    expect(await w.balances()).toEqual({ held: 0n, owed: 80n });
  });

  test('over-capture draws from available and is flagged', async () => {
    const w = await world();
    const a = await w.authorized();
    expect(await w.send(w.capture(a, a.txId, 120))).toEqual(posted('OVER_CAPTURE'));
    expect(await w.balances()).toEqual({ held: 0n, owed: 120n });
  });

  test('a capture after release is posted from available', async () => {
    const w = await world();
    const a = await w.authorized();
    const [hold] = await w.holdRows();
    await w.ledger.releaseHold({ orgId: w.orgId, idempotencyKey: 'expire', holdId: hold!.id });
    expect(await w.send(w.capture(a, a.txId, 100))).toEqual(posted('OVER_CAPTURE'));
    expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
  });

  test('a redelivery returns the first answer', async () => {
    const w = await world();
    const a = await w.authorized();
    const body = w.capture(a, a.txId, 120);
    const first = await w.send(body);
    expect(await w.send(body)).toEqual(first);
    expect((await w.balances()).owed).toBe(120n);
  });

  test.each([true, false])('20 concurrent copies post once (final=%s)', async (final) => {
    const w = await world();
    const a = await w.authorized();
    const body = w.capture(a, a.txId, 40, { final });
    const answers = await Promise.all(Array.from({ length: 20 }, () => w.send(body)));
    for (const answer of answers) expect([200, 503]).toContain(answer.status);
    expect(await w.send(body)).toEqual(posted());
    expect(await w.balances()).toEqual({ held: final ? 0n : 60n, owed: 40n });
  });

  test('the same event id with another amount is 409', async () => {
    const w = await world();
    const a = await w.authorized();
    const body = w.capture(a, a.txId, 40, { final: false });
    await w.send(body);
    expect((await w.send({ ...body, amount_cents: 5000 })).status).toBe(409);
    expect((await w.balances()).owed).toBe(40n);
  });

  test('a ledger failure is 503 and the redelivery posts once', async () => {
    let failures = 1;
    const w = await world({
      deps: (d) => ({
        ledger: { ...d.ledger, captureHold: async (op) => (failures-- > 0 ? Promise.reject(new Error('down')) : d.ledger.captureHold(op)) },
      }),
    });
    const a = await w.authorized();
    const body = w.capture(a, a.txId, 100);
    expect((await w.send(body)).status).toBe(503);
    expect(await w.send(body)).toEqual(posted());
    expect((await w.balances()).owed).toBe(100n);
  });

  test('a crash after posting records the outcome without posting again', async () => {
    let failures = 1;
    const failingOutcome = (db: Deps['db']): Deps['db'] =>
      new Proxy(db, {
        get(target, property, receiver) {
          if (property !== 'update') return Reflect.get(target, property, receiver);
          return (table: never) => {
            if (table === (cardEvents as never) && failures-- > 0) throw new Error('crash');
            return target.update(table);
          };
        },
      });
    const w = await world({ deps: (d) => ({ db: failingOutcome(d.db) }) });
    const a = await w.authorized();
    const body = w.capture(a, a.txId, 40, { final: false });
    expect((await w.send(body)).status).toBe(503);
    expect(await w.send(body)).toEqual(posted());
    expect(await w.balances()).toEqual({ held: 60n, owed: 40n });
  });

  test('a bad signature is 401 and an invalid payload 400', async () => {
    const w = await world();
    const send = (body: string, secret: string) => {
      const at = new Date().toISOString();
      return w.app.inject({
        method: 'POST', url: '/webhooks/issuer/events', payload: body,
        headers: { 'content-type': 'application/json', 'x-timestamp': at, 'x-signature': signWebhook(secret, at, body) },
      });
    };
    expect((await send('{}', 'wrong')).statusCode).toBe(401);
    expect((await send('{}', 'test-webhook-secret')).statusCode).toBe(400);
  });
});
