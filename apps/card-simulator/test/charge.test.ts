import { randomBytes } from 'node:crypto';
import { containsCardNumber } from '@vouchcard/unlock-store';
import pg from 'pg';
import { TEST_ADMIN_URL } from '@vouchcard/db/testing';
import { describe, expect, test, vi } from 'vitest';
import { merchant, redis, world } from './helpers';

const card = async (w: Awaited<ReturnType<typeof world>>, token: string) => (await w.reveal(token)).json();

describe('the simulated issuer', () => {
  test('issues one test number per token, Luhn-valid and starting 999999', async () => {
    const w = await world();
    const { token } = await w.cleared();
    const first = await card(w, token);
    expect(await card(w, token)).toEqual(first);
    expect(first.number).toMatch(/^999999\d{10}$/);
    expect(containsCardNumber(first.number)).toBe(true);
    expect(first.expiry).toMatch(/^(0[1-9]|1[0-2])\/\d{2}$/);
    expect(first.cvc).toMatch(/^\d{3}$/);
    expect((await card(w, (await w.cleared()).token)).number).not.toBe(first.number);
  });

  test('reveals nothing without the reveal secret', async () => {
    const w = await world();
    const { token } = await w.cleared();
    for (const secret of ['', 'wrong', 'test-reveal-secreT']) {
      const res = await w.reveal(token, secret);
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('999999');
    }
  });

  test.each(['number', 'token'])('charging the %s lands on the ledger and is captured', async (by) => {
    const w = await world();
    const { token, clearanceId } = await w.cleared();
    const paying = by === 'number' ? { card: await card(w, token) } : { cardToken: token };
    expect(await w.charge({ ...paying, amountCents: 6000, merchant })).toEqual({ result: 'APPROVED', reasons: [] });
    expect(await w.txRows()).toMatchObject([{ clearanceId, state: 'AUTHORIZED', amountMicros: 60_000_000n }]);
    await expect.poll(w.holdRows).toMatchObject([{ status: 'CLOSED', capturedMicros: 60_000_000n }]);
  });

  test('declines a wrong number, expiry or code without any webhook', async () => {
    const send = vi.fn(fetch);
    const w = await world({ fetch: send });
    const { token } = await w.cleared();
    const real = await card(w, token);
    for (const wrong of [{ number: '9999990000000000' }, { expiry: '01/20' }, { cvc: real.cvc === '000' ? '001' : '000' }]) {
      expect(await w.charge({ card: { ...real, ...wrong }, amountCents: 100, merchant }))
        .toEqual({ result: 'DECLINED', reasons: ['UNKNOWN_CARD'] });
    }
    expect(await w.charge({ cardToken: `tok_${randomBytes(32).toString('hex')}`, amountCents: 100, merchant }))
      .toEqual({ result: 'DECLINED', reasons: ['NO_UNLOCK'] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('passes on what the authorization webhook decides', async () => {
    const w = await world();
    const { token } = await w.cleared(50);
    expect(await w.charge({ cardToken: token, amountCents: 5001, merchant }))
      .toEqual({ result: 'DECLINED', reasons: ['OVER_MAXIMUM'] });
  });

  /** Posts to the events webhook fail the first `failures` times; the event IDs sent are kept. */
  const flakyEvents = (failures: number) => {
    const eventIds: string[] = [];
    const fetchFn: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/webhooks/issuer/events')) {
        eventIds.push(JSON.parse(String(init!.body)).event_id);
        if (eventIds.length <= failures) throw new Error('unreachable');
      }
      return fetch(url, init);
    };
    return { eventIds, fetchFn };
  };

  test('a capture that cannot be delivered is tried again until it is, and the charge stays approved', async () => {
    const flaky = flakyEvents(5);
    const w = await world({ fetch: flaky.fetchFn, retryMs: [5, 5, 5, 5, 5] });
    const { token } = await w.cleared();
    expect((await w.charge({ cardToken: token, amountCents: 100, merchant })).result).toBe('APPROVED');
    await expect.poll(w.holdRows).toMatchObject([{ status: 'CLOSED', capturedMicros: 1_000_000n }]);
    expect(flaky.eventIds).toHaveLength(6);
    expect(new Set(flaky.eventIds).size).toBe(1);
  });

  test('a capture that hangs does not keep the shop waiting', async () => {
    const hangs: typeof fetch = (url, init) => (String(url).endsWith('/webhooks/issuer/events')
      ? new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('timed out'))))
      : fetch(url, init));
    const w = await world({ fetch: hangs, retryMs: [] });
    const { token } = await w.cleared();
    const started = Date.now();
    expect((await w.charge({ cardToken: token, amountCents: 100, merchant })).result).toBe('APPROVED');
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test('closing the simulator stops the retries', async () => {
    const flaky = flakyEvents(Infinity);
    const w = await world({ fetch: flaky.fetchFn, retryMs: [100, 100, 100] });
    const { token } = await w.cleared();
    await w.charge({ cardToken: token, amountCents: 100, merchant });
    await w.simulator.close();
    const sent = flaky.eventIds.length;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(flaky.eventIds).toHaveLength(sent);
  });

  /** The authorization reaches the webhook, but the reply to the first `lost` attempts does not come back. */
  const lostReplies = (lost: number): typeof fetch => {
    let attempts = 0;
    return async (url, init) => {
      const response = await fetch(url, init);
      if (String(url).endsWith('/webhooks/issuer/auth') && ++attempts <= lost) throw new Error('reply lost');
      return response;
    };
  };

  test('a lost approval is asked for again and reaches the shop', async () => {
    const w = await world({ fetch: lostReplies(1) });
    const { token } = await w.cleared();
    expect(await w.charge({ cardToken: token, amountCents: 100, merchant })).toEqual({ result: 'APPROVED', reasons: [] });
    expect(await w.txRows()).toHaveLength(1);
    await expect.poll(w.holdRows).toMatchObject([{ status: 'CLOSED', capturedMicros: 1_000_000n }]);
  });

  test('an approval that never comes back is reversed', async () => {
    const w = await world({ fetch: lostReplies(Infinity) });
    const { token } = await w.cleared();
    expect(await w.charge({ cardToken: token, amountCents: 100, merchant }))
      .toEqual({ result: 'DECLINED', reasons: ['ISSUER_UNAVAILABLE'] });
    await expect.poll(w.holdRows).toMatchObject([{ status: 'CLOSED', capturedMicros: 0n }]);
  });

  test('a request it cannot read is refused without being echoed', async () => {
    const w = await world();
    const res = await w.simulator.inject({
      method: 'POST', url: '/charges', payload: '{"card":"9999991234567890', headers: { 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('999999');
  });

  test('leaves the number in no log line, database row or Redis value', async () => {
    const lines: string[] = [];
    const spies = (['log', 'error', 'warn', 'info'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(' '))));
    const w = await world();
    const { token } = await w.cleared();
    const issued = await card(w, token);
    await w.charge({ card: issued, amountCents: 100, merchant });
    spies.forEach((spy) => spy.mockRestore());

    const client = new pg.Client({ connectionString: TEST_ADMIN_URL });
    await client.connect();
    const tables = await client.query("select tablename from pg_tables where schemaname = 'public'");
    for (const { tablename } of tables.rows) {
      const found = await client.query(`select count(*)::int as n from "${tablename}" t where t::text like $1`, [`%${issued.number}%`]);
      expect(found.rows[0].n, tablename).toBe(0);
    }
    await client.end();
    for (const key of await redis.keys('vouch:*')) {
      const value = (await redis.type(key)) === 'hash' ? JSON.stringify(await redis.hgetall(key)) : await redis.get(key);
      expect(value).not.toContain(issued.number);
    }
    expect(lines.join('\n')).not.toContain(issued.number);
  });
});
