import pg from 'pg';
import { migrate } from './migrate';

export const TEST_ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ?? 'postgres://vouch_owner:vouch_owner_local@127.0.0.1:54329/vouchcard';
export const TEST_APP_URL =
  process.env.DATABASE_URL ?? 'postgres://vouch_app:vouch_app_local@127.0.0.1:54329/vouchcard';
export const TEST_PROXY_URL =
  process.env.PROXY_DATABASE_URL ?? 'postgres://vouch_proxy:vouch_proxy_local@127.0.0.1:54329/vouchcard';
export const TEST_GATEWAY_URL =
  process.env.GATEWAY_DATABASE_URL ?? 'postgres://vouch_gateway:vouch_gateway_local@127.0.0.1:54329/vouchcard';
export const TEST_REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:63799';

/** Migrate, then give the service roles their local passwords (migrations set none). */
export async function setupTestDatabase(): Promise<void> {
  await migrate(TEST_ADMIN_URL);
  const client = new pg.Client({ connectionString: TEST_ADMIN_URL });
  await client.connect();
  try {
    await client.query("alter role vouch_app password 'vouch_app_local'");
    await client.query("alter role vouch_proxy password 'vouch_proxy_local'");
    await client.query("alter role vouch_gateway password 'vouch_gateway_local'");
  } finally {
    await client.end();
  }
}
