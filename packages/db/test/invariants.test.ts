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

async function seedSpend(c: pg.Client) {
  const { org } = await seedAccounts(c);
  const [agent, key, mandate] = [randomUUID(), randomUUID(), randomUUID()];
  await c.query("insert into agent_identities (id, org_id, did, name) values ($1,$2,$3,'a')", [agent, org, `did:x:${agent}`]);
  await c.query("insert into principal_keys (id, org_id, principal_id, public_key) values ($1,$2,$3,'k')", [key, org, randomUUID()]);
  await c.query(
    `insert into mandates (id, org_id, agent_id, principal_key_id, document, chain_id, expires_at)
     values ($1,$2,$3,$4,'{}',$1,now() + interval '1 day')`,
    [mandate, org, agent, key],
  );
  return { org, agent, mandate };
}

type Seed = Awaited<ReturnType<typeof seedSpend>>;

async function seedClearance(c: pg.Client, s: Seed) {
  const [clearance, card] = [randomUUID(), randomUUID()];
  await c.query(
    `insert into intent_clearances (id, org_id, agent_id, mandate_id, idempotency_key, request_hash, request,
       merchant_name_normalized, requested_micros, max_micros, mcc, currency, first_time_merchant, status, trace_id)
     values ($1,$2,$3,$4,$5,'h','{}','SHOPCO',100,103,'4511','USD',true,'APPROVED','t')`,
    [clearance, s.org, s.agent, s.mandate, randomUUID()],
  );
  await c.query(
    `insert into virtual_cards (id, org_id, clearance_id, mandate_id, issuer_provider, token, card_type, status)
     values ($1,$2,$3,$4,'simulated',$5,'SINGLE_USE','ACTIVE')`,
    [card, s.org, clearance, s.mandate, `tok_${randomUUID()}`],
  );
  return { clearance, card };
}

const insertCardTx = (c: pg.Client, s: Seed, ids: { clearance: string; card: string }, issuerTx: string) =>
  c.query(
    `insert into card_transactions (id, org_id, card_id, clearance_id, issuer_provider, issuer_tx_id, state,
       fingerprint, mcc, merchant_descriptor, amount_micros, payload)
     values ($1,$2,$3,$4,'simulated',$5,'PENDING','f','4511','SHOPCO',100,'{}')`,
    [randomUUID(), s.org, ids.card, ids.clearance, issuerTx],
  );

describe('database invariants', () => {
  test('two holds cannot share a clearance', async () => {
    const s = await seedSpend(app);
    const clearance = randomUUID();
    const hold = () =>
      app.query('insert into holds (id, org_id, mandate_id, amount_micros, clearance_id) values ($1,$2,$3,1,$4)',
        [randomUUID(), s.org, s.mandate, clearance]);
    await hold();
    await expect(hold()).rejects.toThrow(/duplicate key/);
  });

  test('one issuer transaction id is recorded once', async () => {
    const s = await seedSpend(app);
    const ids = await seedClearance(app, s);
    const issuerTx = randomUUID();
    await insertCardTx(app, s, ids, issuerTx);
    await expect(insertCardTx(app, s, ids, issuerTx)).rejects.toThrow(/duplicate key/);
  });

  test.each(['intent_clearances', 'virtual_cards', 'card_transactions'])('app role can read %s', async (table) => {
    await expect(app.query(`select 1 from ${table} limit 1`)).resolves.toBeDefined();
  });

  test.each([
    'update intent_clearances set max_micros = 1',
    'update intent_clearances set request = request',
    'update virtual_cards set token = token',
    'update card_transactions set amount_micros = 1',
    'delete from intent_clearances',
  ])('app role cannot: %s', async (sql) => {
    await expect(app.query(sql)).rejects.toThrow(/permission denied/);
  });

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

describe('card events', () => {
  const insert = () =>
    app.query(
      `insert into card_events (id, provider, event_id, type, fingerprint, payload) values ($1, 'simulated', $2, 'capture', 'f', '{}')`,
      [randomUUID(), randomUUID()],
    );

  test('the app role may record an event and set its outcome only', async () => {
    await insert();
    await app.query(`update card_events set outcome = 'POSTED', flags = '{X}', org_id = null, ledger_tx_id = null`);
    await expect(app.query(`update card_events set fingerprint = 'other'`)).rejects.toThrow(/permission denied/);
    await expect(app.query('delete from card_events')).rejects.toThrow(/permission denied/);
  });

  test('receivables may be negative but held may not', async () => {
    const { org } = await seedAccounts(app);
    const balances = (held: number, receivable: number) =>
      app.query(
        `insert into credit_balances (org_id, currency, limit_micros, available_micros, held_micros, receivable_micros)
         values ($1, 'USD', 100, $2, $3, $4)`,
        [org, 100 - held - receivable, held, receivable],
      );
    await expect(balances(-1, 0)).rejects.toThrow(/balances_non_negative/);
    await balances(0, -10);
  });
});

describe('x402 payments', () => {
  async function seedPayment() {
    const org = randomUUID();
    const agent = randomUUID();
    await app.query('insert into organizations (id, name) values ($1, $2)', [org, 'test']);
    await app.query(`insert into agent_identities (id, org_id, did, name) values ($1, $2, $3, 'a')`, [agent, org, randomUUID()]);
    const insert = (key: string, state = 'RECEIVED') =>
      app.query(
        `insert into payments (id, org_id, agent_id, mandate_id, idempotency_key, request_hash, network, asset, payer, pay_to,
           amount_micros, nonce, valid_before, state)
         values ($1, $2, $3, $4, $5, 'h', 'eip155:84532', '0xa', '0xp', '0xt', 4000, $6, now(), $7)`,
        [randomUUID(), org, agent, randomUUID(), key, randomUUID(), state],
      );
    return { org, insert };
  }

  test('one payment per idempotency key, known states only', async () => {
    const { insert } = await seedPayment();
    await insert('k');
    await expect(insert('k')).rejects.toThrow(/duplicate key/);
    await expect(insert('other', 'SENT')).rejects.toThrow(/payment_state/);
  });

  test('the app role may move a payment on but not change its terms', async () => {
    const { org, insert } = await seedPayment();
    await insert('k');
    await app.query(`update payments set state = 'SIGNED', header = 'x', reasons = '{X}', hold_id = $2 where org_id = $1`, [org, randomUUID()]);
    for (const set of ['amount_micros = 1', `pay_to = '0xz'`, `valid_before = now()`, `nonce = 'n'`]) {
      await expect(app.query(`update payments set ${set} where org_id = $1`, [org])).rejects.toThrow(/permission denied/);
    }
    await expect(app.query('delete from payments')).rejects.toThrow(/permission denied/);
  });

  test.each([
    ['signed with no hold', `state = 'SIGNED', header = 'x'`],
    ['signed with no header', `state = 'SIGNED', hold_id = gen_random_uuid()`],
    ['a header on an unsigned payment', `header = 'x'`],
    ['billed without being signed', `state = 'PAID'`],
  ])('the database refuses %s', async (_name, set) => {
    const { org, insert } = await seedPayment();
    await insert('k');
    await expect(app.query(`update payments set ${set} where org_id = $1`, [org])).rejects.toThrow(/payment_/);
  });

  test('a finished payment stays finished, and a signed one keeps its header and hold', async () => {
    const { org, insert } = await seedPayment();
    await insert('k');
    const set = (sql: string) => app.query(`update payments set ${sql} where org_id = $1`, [org]);
    await set(`state = 'SIGNED', header = 'x', hold_id = gen_random_uuid()`);
    await expect(set(`header = 'y'`)).rejects.toThrow(/payment_/);
    await expect(set(`hold_id = gen_random_uuid()`)).rejects.toThrow(/payment_/);
    await set(`state = 'FREED'`);
    for (const state of ['SIGNED', 'RECEIVED', 'PAID']) await expect(set(`state = '${state}'`)).rejects.toThrow(/payment_/);
  });

  test('holds can be looked up in the ledger by index', async () => {
    const { rows } = await owner.query(
      `select indexdef from pg_indexes where tablename = 'ledger_transactions' and indexdef like '%(hold_id)%'`,
    );
    expect(rows).toHaveLength(1);
  });

  test('a used nonce is recorded once and never removed', async () => {
    const nonce = randomUUID();
    const use = () =>
      app.query(`insert into simulated_chain_uses (network, asset, payer, nonce) values ('n', 'a', 'p', $1)`, [nonce]);
    await use();
    await expect(use()).rejects.toThrow(/duplicate key/);
    await expect(app.query('delete from simulated_chain_uses')).rejects.toThrow(/permission denied/);
  });
});

describe('statements', () => {
  async function seed() {
    const org = randomUUID();
    await app.query('insert into organizations (id, name) values ($1, $2)', [org, 'test']);
    const statement = (month: string, id = randomUUID()) =>
      app.query(
        `insert into statements (id, org_id, month, period_end, opening_micros, closing_micros, amount_due_micros, due_at)
         values ($1, $2, $3, now(), 0, 0, 0, now())`,
        [id, org, month],
      );
    const line = (statementId: string, ledgerTxId: string, orgId = org) =>
      app.query(
        `insert into statement_lines (id, statement_id, org_id, ledger_tx_id, at, kind, amount_micros, description)
         values ($1, $2, $3, $4, now(), 'CARD', 100, '')`,
        [randomUUID(), statementId, orgId, ledgerTxId],
      );
    const issue = async (month: string, ledgerTxId: string) => {
      const id = randomUUID();
      await inTx(app, async () => {
        await statement(month, id);
        await line(id, ledgerTxId);
      });
      return id;
    };
    return { org, statement, line, issue, tx: () => insertTx(app, org) };
  }

  test('one statement per organization and month', async () => {
    const s = await seed();
    await s.statement('2026-01');
    await expect(s.statement('2026-01')).rejects.toThrow(/duplicate key/);
    await expect(s.statement('2026-13')).rejects.toThrow(/statement_month/);
  });

  test('a line cannot be added to a statement issued earlier, or for another organization', async () => {
    const s = await seed();
    const id = await s.issue('2026-01', await s.tx());
    await expect(s.line(id, await s.tx())).rejects.toThrow(/statement_line_outside/);
    const other = await seed();
    const tx = await s.tx();
    const fresh = randomUUID();
    await expect(
      inTx(app, async () => {
        await s.statement('2026-02', fresh);
        await other.line(fresh, tx);
      }),
    ).rejects.toThrow(/statement_line_outside/);
  });

  test('a ledger transaction is on one line only', async () => {
    const s = await seed();
    const tx = await s.tx();
    await s.issue('2026-01', tx);
    await expect(s.issue('2026-02', tx)).rejects.toThrow(/duplicate key/);
  });

  test.each([
    ['statements', `closing_micros = 1`],
    ['statement_lines', `amount_micros = 1`],
    ['bank_payments', `amount_micros = 1`],
  ])('the app role cannot update or delete %s', async (table, set) => {
    await expect(app.query(`update ${table} set ${set}`)).rejects.toThrow(/permission denied/);
    await expect(app.query(`delete from ${table}`)).rejects.toThrow(/permission denied/);
  });
});
