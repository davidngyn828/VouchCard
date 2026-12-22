import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ADMIN_URL, APP_URL } from './env';

const owner = new pg.Client({ connectionString: ADMIN_URL });
const app = new pg.Client({ connectionString: APP_URL });
beforeAll(async () => {
  await owner.connect();
  await app.connect();
});
afterAll(async () => {
  await owner.end();
  await app.end();
});

async function seedAccounts(c: pg.Client) {
  const org = randomUUID();
  const [a, b] = [randomUUID(), randomUUID()];
  await c.query('insert into organizations (id, name) values ($1, $2)', [org, 'test']);
  await c.query(
    `insert into ledger_accounts (id, org_id, account_type, currency)
     values ($1, $3, 'AVAILABLE_CREDIT', 'USD'), ($2, $3, 'PENDING_AUTH_HOLDS', 'USD')`,
    [a, b, org],
  );
  return { org, a, b };
}

async function insertTx(c: pg.Client, org: string, status = 'POSTED') {
  const id = randomUUID();
  await c.query(
    `insert into ledger_transactions (id, org_id, idempotency_key, request_hash, type, status, amount_micros, spend_at)
     values ($1, $2, $3, 'h', 'RESERVE_HOLD', $4, 100, now())`,
    [id, org, randomUUID(), status],
  );
  return id;
}

const entry = (c: pg.Client, tx: string, account: string, direction: 'DEBIT' | 'CREDIT', amount = 100) =>
  c.query(
    'insert into ledger_entries (id, ledger_tx_id, account_id, direction, amount_micros) values ($1,$2,$3,$4,$5)',
    [randomUUID(), tx, account, direction, amount],
  );

async function inTx<T>(c: pg.Client, fn: () => Promise<T>): Promise<T> {
  await c.query('begin');
  try {
    const result = await fn();
    await c.query('commit');
    return result;
  } catch (e) {
    await c.query('rollback');
    throw e;
  }
}

async function committedTx(c: pg.Client, status = 'POSTED') {
  const seed = await seedAccounts(c);
  const tx = await inTx(c, async () => {
    const id = await insertTx(c, seed.org, status);
    if (status === 'POSTED') {
      await entry(c, id, seed.a, 'DEBIT');
      await entry(c, id, seed.b, 'CREDIT');
    }
    return id;
  });
  return { ...seed, tx };
}

describe('database invariants', () => {
  test('no migration contains a password', () => {
    const dir = new URL('../drizzle/', import.meta.url);
    const migrations = readdirSync(dir).filter((f) => f.endsWith('.sql'));
    expect(migrations.length).toBeGreaterThan(0);
    for (const file of migrations) expect(readFileSync(new URL(file, dir), 'utf8')).not.toMatch(/password\s+'/i);
  });

  test('balanced entries commit', async () => {
    await expect(committedTx(app)).resolves.toBeDefined();
  });

  test('unbalanced entries fail at commit', async () => {
    const { org, a, b } = await seedAccounts(app);
    await expect(
      inTx(app, async () => {
        const tx = await insertTx(app, org);
        await entry(app, tx, a, 'DEBIT', 100);
        await entry(app, tx, b, 'CREDIT', 99);
      }),
    ).rejects.toThrow(/unbalanced ledger transaction/);
  });

  test('no entry can be added in a later transaction', async () => {
    const { tx, a, b } = await committedTx(app);
    await expect(
      inTx(app, async () => {
        await entry(app, tx, a, 'DEBIT');
        await entry(app, tx, b, 'CREDIT');
      }),
    ).rejects.toThrow(/entry outside its transaction/);
  });

  test('no entry under a REJECTED transaction', async () => {
    const { org, a } = await seedAccounts(app);
    await expect(
      inTx(app, async () => entry(app, await insertTx(app, org, 'REJECTED'), a, 'DEBIT')),
    ).rejects.toThrow(/entry outside its transaction/);
  });

  test.each([
    'update ledger_entries set amount_micros = 1',
    'delete from ledger_entries',
    'truncate ledger_entries cascade',
    "update ledger_transactions set type = 'X'",
    'delete from ledger_transactions',
    'truncate ledger_transactions cascade',
  ])('refused even for the owner: %s', async (sql) => {
    await committedTx(app);
    await expect(owner.query(sql)).rejects.toThrow(/append-only/);
  });

  test.each([
    'update ledger_entries set amount_micros = 1',
    'alter table ledger_entries disable trigger all',
  ])('app role cannot: %s', async (sql) => {
    await expect(app.query(sql)).rejects.toThrow(/permission denied|must be owner/);
  });

  test.each([
    "update mandates set chain_id = gen_random_uuid()",
    'update mandates set document = document',
    'update mandates set expires_at = now()',
    'update holds set amount_micros = 1',
    'update holds set mandate_id = gen_random_uuid()',
    'update agent_identities set did = did',
    'update credit_balances set org_id = org_id',
  ])('app role cannot rewrite fixed columns: %s', async (sql) => {
    await expect(app.query(sql)).rejects.toThrow(/permission denied/);
  });

  test.each([
    'update mandates set revoked_at = revoked_at where false',
    'update holds set captured_micros = 0, released_micros = 0, over_captured_micros = 0, status = status where false',
    'update agent_identities set status = status where false',
  ])('app role can still: %s', async (sql) => {
    await expect(app.query(sql)).resolves.toBeDefined();
  });

  test("an entry cannot point at another organization's account", async () => {
    const mine = await seedAccounts(app);
    const theirs = await seedAccounts(app);
    await expect(
      inTx(app, async () => {
        const tx = await insertTx(app, mine.org);
        await entry(app, tx, theirs.a, 'DEBIT');
        await entry(app, tx, theirs.b, 'CREDIT');
      }),
    ).rejects.toThrow(/another organization/);
  });

  test.each([
    ['broken invariant', 100, 100, 100, 0, 'USD'],
    ['negative holds', 100, 101, -1, 0, 'USD'],
    ['another currency', 100, 100, 0, 0, 'EUR'],
  ])('credit_balances rejects %s', async (_name, limit, available, held, receivable, currency) => {
    const { org } = await seedAccounts(app);
    await expect(
      app.query(
        `insert into credit_balances (org_id, currency, limit_micros, available_micros, held_micros, receivable_micros)
         values ($1,$2,$3,$4,$5,$6)`,
        [org, currency, limit, available, held, receivable],
      ),
    ).rejects.toThrow(/check constraint/);
  });
});
