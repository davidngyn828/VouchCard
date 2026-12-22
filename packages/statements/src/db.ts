import type { Db as Database } from '@vouchcard/db';

export { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';

/** The database, or a transaction on it. */
export type Db = Database | Parameters<Parameters<Database['transaction']>[0]>[0];
