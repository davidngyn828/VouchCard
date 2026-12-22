import { migrate } from '@vouchcard/db';
import pg from 'pg';

export default async function setup() {
  const adminUrl =
    process.env.DATABASE_ADMIN_URL ?? 'postgres://vouch_owner:vouch_owner_local@127.0.0.1:54329/vouchcard';
  await migrate(adminUrl);
  await setLocalPassword(adminUrl);
}

/** Local test credential only; migrations deliberately set none. */
async function setLocalPassword(adminUrl: string) {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("alter role vouch_app password 'vouch_app_local'");
  } finally {
    await client.end();
  }
}
