/**
 * A database and Redis connection for one service process that can be stopped. When the chosen write has
 * landed, the process never learns of it and nothing it does afterwards happens: every later call fails,
 * error handlers and rollbacks included. No production code knows about this.
 */
import * as schema from '@vouchcard/db';
import type { Db } from '@vouchcard/db';
import { TEST_APP_URL, TEST_REDIS_URL } from '@vouchcard/db/testing';
import { createRedis, type Redis } from '@vouchcard/unlock-store';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

export type Mortal = {
  db: Db;
  redis: Redis;
  /** Durable writes that have landed. */
  writes(): number;
  /** Stop after `n` more writes. */
  dieAfter(n: number): void;
  dead(): boolean;
  close(): Promise<void>;
};

export class Stopped extends Error {
  constructor() {
    super('the process has stopped');
  }
}

const WRITE = /^\s*(insert|update|delete)\b/i;
const textOf = (query: unknown) => (typeof query === 'string' ? query : (query as { text: string }).text);
const READ = /^(get|hget|hgetall|exists|keys|type|ttl)$/;

export async function mortal(): Promise<Mortal> {
  const pool = new pg.Pool({ connectionString: TEST_APP_URL, max: 10 });
  const redis = createRedis(TEST_REDIS_URL);
  await redis.connect();
  let writes = 0;
  let limit = Infinity;
  let dead = false;

  const alive = () => {
    if (dead) throw new Stopped();
  };
  /** A write has landed. If it was the last one, the answer to it is never seen. */
  const landed = () => {
    if (++writes === limit) {
      dead = true;
      throw new Stopped();
    }
  };

  async function once<T>(isWrite: boolean, run: () => Promise<T>): Promise<T> {
    alive();
    const result = await run();
    if (isWrite) landed();
    // Something else may have been the last write while this one was under way.
    alive();
    return result;
  }

  const client = (real: pg.PoolClient) => {
    let inTransaction = false;
    let wrote = false;
    return new Proxy(real, {
      get(target, name) {
        // A connection left mid-transaction by a dead process is closed, which frees its locks.
        if (name === 'release') return () => target.release(dead);
        if (name !== 'query') return Reflect.get(target, name);
        return async (query: unknown, values?: unknown[]) => {
          const text = textOf(query);
          const run = () => target.query(query as string, values);
          if (/^\s*begin\b/i.test(text)) {
            [inTransaction, wrote] = [true, false];
            return once(false, run);
          }
          if (/^\s*commit\b/i.test(text)) {
            inTransaction = false;
            return once(wrote, run);
          }
          if (/^\s*rollback\b/i.test(text)) {
            inTransaction = false;
            return once(false, run);
          }
          if (inTransaction) wrote ||= WRITE.test(text);
          return once(!inTransaction && WRITE.test(text), run);
        };
      },
    });
  };

  const mortalPool = new Proxy(pool, {
    get(target, name) {
      if (name === 'query') {
        return (query: unknown, values?: unknown[]) =>
          once(WRITE.test(textOf(query)), () => target.query(query as string, values));
      }
      if (name === 'connect') return async () => (alive(), client(await target.connect()));
      return Reflect.get(target, name);
    },
  });

  const chain = (real: object): object => new Proxy(real, {
    get(target, name) {
      const value = Reflect.get(target, name) as (...args: unknown[]) => unknown;
      if (name === 'exec') return () => once(true, () => value.call(target) as Promise<unknown>);
      return (...args: unknown[]) => chain(value.apply(target, args) as object);
    },
  });

  const mortalRedis = new Proxy(redis, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== 'function') return value;
      if (name === 'multi') return () => (alive(), chain(target.multi()));
      return (...args: unknown[]) =>
        once(!READ.test(String(name)), () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
    },
  });

  return {
    db: drizzle(mortalPool, { schema }) as unknown as Db,
    redis: mortalRedis,
    writes: () => writes,
    dieAfter: (n) => {
      limit = writes + n;
    },
    dead: () => dead,
    close: async () => {
      await redis.quit();
      await pool.end();
    },
  };
}
