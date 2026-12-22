import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema>;

export function createDb(url: string, max = 10, options: pg.PoolConfig = {}) {
  const pool = new pg.Pool({ connectionString: url, max, ...options });
  return { db: drizzle(pool, { schema }) as Db, pool, close: () => pool.end() };
}
