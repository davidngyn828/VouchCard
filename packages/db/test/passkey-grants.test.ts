import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { TEST_ADMIN_URL, TEST_APP_URL, TEST_GATEWAY_URL, TEST_PROXY_URL } from '../src/testing';

const connect = (connectionString: string) => new pg.Client({ connectionString });
const owner = connect(TEST_ADMIN_URL);
const app = connect(TEST_APP_URL);
const gateway = connect(TEST_GATEWAY_URL);
const proxy = connect(TEST_PROXY_URL);
const clients = [owner, app, gateway, proxy];

const org = randomUUID();
let key: string;

beforeAll(async () => {
  await Promise.all(clients.map((c) => c.connect()));
  await owner.query('insert into organizations (id, name) values ($1, $2)', [org, 'grants']);
  const inserted = await owner.query(
    `insert into principal_keys (org_id, principal_id, public_key) values ($1, $2, 'k') returning id`, [org, randomUUID()],
  );
  key = inserted.rows[0].id;
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.end()));
});

const addPasskey = (c: pg.Client, credentialId: string = randomUUID()) =>
  c.query(
    `insert into passkeys (org_id, principal_key_id, credential_id, public_key, rp_id, origin, name)
     values ($1, $2, $3, 'pem', 'localhost', 'http://localhost:3000', 'n')`,
    [org, key, credentialId],
  );
const addCode = (c: pg.Client) =>
  c.query(
    `insert into registration_codes (code_hash, org_id, principal_key_id, expires_at) values ($1, $2, $3, now())`,
    [randomUUID(), org, key],
  );
const denied = /permission denied/;

test('the services user reads passkeys and cannot add, change or remove one', async () => {
  await addPasskey(owner);
  await expect(app.query('select * from passkeys')).resolves.toBeDefined();
  await expect(addPasskey(app)).rejects.toThrow(denied);
  await expect(app.query('update passkeys set removed_at = now()')).rejects.toThrow(denied);
  await expect(app.query('delete from passkeys')).rejects.toThrow(denied);
});

test('the services user and the proxy cannot read or write registration codes', async () => {
  for (const client of [app, proxy]) {
    await expect(client.query('select * from registration_codes')).rejects.toThrow(denied);
    await expect(addCode(client)).rejects.toThrow(denied);
  }
});

test('the gateway adds a passkey and a code, and changes only removed_at and used_at', async () => {
  const id = randomUUID();
  await addPasskey(gateway, id);
  await addCode(gateway);
  await gateway.query('update passkeys set removed_at = now() where credential_id = $1', [id]);
  await gateway.query('update registration_codes set used_at = now() where org_id = $1', [org]);
  await expect(gateway.query(`update passkeys set public_key = 'x'`)).rejects.toThrow(denied);
  await expect(gateway.query(`update registration_codes set expires_at = now()`)).rejects.toThrow(denied);
  await expect(gateway.query('delete from passkeys')).rejects.toThrow(denied);
});

test('the gateway has what the services user has', async () => {
  await expect(gateway.query('select * from credit_balances for update')).resolves.toBeDefined();
  await expect(gateway.query('update mandates set revoked_at = now() where false')).resolves.toBeDefined();
});
