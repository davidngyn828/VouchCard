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
    expect(await w.holdRows()).toMatchObject([{ status: 'CLOSED', capturedMicros: 60_000_000n }]);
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

  test('a capture that cannot be delivered is retried and the charge stays approved', async () => {
    const eventIds: string[] = [];
    const flaky: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/webhooks/issuer/events')) {
        eventIds.push(JSON.parse(String(init!.body)).event_id);
        if (eventIds.length < 3) throw new Error('unreachable');
      }
      return fetch(url, init);
    };
    const w = await world({ fetch: flaky });
    const { token } = await w.cleared();
    expect((await w.charge({ cardToken: token, amountCents: 100, merchant })).result).toBe('APPROVED');
    expect(eventIds).toHaveLength(3);
    expect(new Set(eventIds).size).toBe(1);
    expect(await w.holdRows()).toMatchObject([{ status: 'CLOSED' }]);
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
