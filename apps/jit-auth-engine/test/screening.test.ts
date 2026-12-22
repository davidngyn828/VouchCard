import { expect, test, vi } from 'vitest';
import type { Deps } from '../src/app';
import { world } from './helpers';

test('a card number as the transaction id is declined and stored nowhere', async () => {
  const w = await world();
  const { token } = await w.cleared();
  expect(await w.auth(w.payload(token, 41200, { transaction_id: '4111111111111111' }))).toEqual({
    result: 'DECLINED', reasons: ['INVALID_REQUEST'],
  });
  expect(await w.txRows()).toHaveLength(0);
});

/** A real failed query: its error message lists every parameter. */
const badInsert = (db: Deps['db']): Deps['db'] =>
  new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'insert') return Reflect.get(target, property, receiver);
      return (table: never) => ({
        values: (v: object) => target.insert(table).values({ ...v, cardId: 'not-a-uuid' } as never),
      });
    },
  });

test('a failed query logs neither the token nor the payload', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const w = await world({ deps: (d) => ({ db: badInsert(d.db) }) });
  const { token } = await w.cleared();
  expect((await w.auth(w.payload(token))).result).toBe('DECLINED');
  const logged = log.mock.calls.flat().join(' ');
  log.mockRestore();
  expect(logged).toContain('authorization failed');
  expect(logged).not.toContain(token);
  expect(logged).not.toContain('ACME');
});
