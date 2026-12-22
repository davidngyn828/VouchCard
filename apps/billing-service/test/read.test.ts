import { randomUUID } from 'node:crypto';
import { generateKeyPair } from '@vouchcard/mandate-dsl';
import { describe, expect, test, vi } from 'vitest';
import { listStatements } from '../src/read';
import { at, db, pool, USD, world } from './helpers';

describe('reading statements', () => {
  test('a principal lists and reads statements, newest first, with status', async () => {
    const w = await world();
    await w.charge('2025-01-05', 100n * USD);
    await w.charge('2025-02-05', 50n * USD);
    await w.issue('2025-03-01');
    w.onDay('2025-03-02');
    await w.deliver(w.payment(10_000));

    const list = (await w.get('/v1/statements')).json().statements;
    expect(list.map((s: { month: string }) => s.month)).toEqual(['2025-02', '2025-01']);
    expect(list[1]).toEqual({
      id: expect.any(String), month: '2025-01', openingBalance: '0', closingBalance: '100000000', amountDue: '100000000',
      dueAt: expect.any(String), issuedAt: expect.any(String), status: 'PAID', paidAt: expect.any(String),
    });
    expect(list[0]).toMatchObject({ amountDue: '150000000', status: 'OVERDUE', paidAt: null });
  });

  test('listing takes as many queries for five statements as for one', async () => {
    const queriesFor = async (months: number) => {
      const w = await world();
      await w.charge('2025-01-05', USD);
      await w.issue(`2025-0${months + 1}-01`);
      const spy = vi.spyOn(pool, 'query');
      const { statements } = await listStatements(db, w.orgId, at('2025-09-01'));
      const count = spy.mock.calls.length;
      spy.mockRestore();
      expect(statements).toHaveLength(months);
      return count;
    };
    expect(await queriesFor(5)).toBe(await queriesFor(1));
  });

  test('one statement has totals by kind, x402 by seller, and lines in pages', async () => {
    const w = await world();
    for (let i = 0; i < 101; i++) await w.charge('2025-01-05', 10_000n);
    await w.issue('2025-02-01');
    const [{ id }] = (await w.get('/v1/statements')).json().statements;

    const first = (await w.get(`/v1/statements/${id}`)).json();
    expect(first.totals).toEqual({ OTHER: '1010000' });
    expect(first.x402BySeller).toEqual([]);
    expect(first.lines).toHaveLength(100);
    expect(first.lines[0]).toEqual({ at: expect.any(String), kind: 'OTHER', amount: '10000', description: expect.any(String) });
    expect(first.nextPage).toBe(2);
    const second = (await w.get(`/v1/statements/${id}?page=2`)).json();
    expect(second.lines).toHaveLength(1);
    expect(second.nextPage).toBeUndefined();
  });

  test('x402 lines are totalled by seller', async () => {
    const w = await world();
    const sellers = await w.x402('2025-01-05', [4_000n, 6_000n, 5_000n], [0, 0, 1]);
    await w.issue('2025-02-01');
    const [{ id }] = (await w.get('/v1/statements')).json().statements;
    const statement = (await w.get(`/v1/statements/${id}`)).json();
    expect(statement.totals).toEqual({ X402: '15000' });
    expect(statement.x402BySeller).toEqual([
      { seller: sellers[0], count: 2, amount: '10000' },
      { seller: sellers[1], count: 1, amount: '5000' },
    ]);
  });

  test('agents are refused; another organization or unknown id is 404; a bad page is 400', async () => {
    const w = await world();
    const other = await world();
    await w.charge('2025-01-05', USD);
    await w.issue('2025-02-01');
    const [{ id }] = (await w.get('/v1/statements')).json().statements;

    const agentKeys = generateKeyPair();
    const did = `did:example:${randomUUID()}`;
    await w.ledger.registerAgent({ orgId: w.orgId, did, name: 'a', publicKeyPem: agentKeys.publicKeyPem });
    expect((await w.get('/v1/statements', { agent: did, keys: agentKeys })).statusCode).toBe(401);
    expect((await w.get('/v1/statements', { keys: generateKeyPair() })).statusCode).toBe(401);
    expect((await other.get(`/v1/statements/${id}`)).statusCode).toBe(404);
    expect((await other.get('/v1/statements')).json()).toEqual({ statements: [] });
    expect((await w.get(`/v1/statements/${randomUUID()}`)).statusCode).toBe(404);
    expect((await w.get('/v1/statements/nonsense')).statusCode).toBe(404);
    expect((await w.get(`/v1/statements/${id}?page=0`)).statusCode).toBe(400);
  });
});
