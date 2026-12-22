import { migrate } from '../src/index';
import pg from 'pg';
import { ADMIN_URL } from './env';

export default async function setup() {
  await migrate(ADMIN_URL);
  await setLocalPassword(ADMIN_URL);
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
