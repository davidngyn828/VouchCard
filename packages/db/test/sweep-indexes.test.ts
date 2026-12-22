import { sql } from 'drizzle-orm';
import { afterAll, expect, test } from 'vitest';
import { createDb } from '../src/client';
import { TEST_ADMIN_URL } from '../src/testing';

const { db, close } = createDb(TEST_ADMIN_URL, 1);
afterAll(() => close());

/** The plan when reading the whole table is ruled out: it names an index only if one can serve the query. */
const plan = (query: string) => db.transaction(async (tx) => {
  await tx.execute(sql`set local enable_seqscan = off`);
  return (await tx.execute(sql.raw(`explain ${query}`))).rows.map((row) => Object.values(row)[0]).join('\n');
});

test.each([
  ['card_events_unposted',
    "select event_id from card_events where provider = 'simulated' and outcome is null and created_at < now() order by created_at"],
  ['clearances_processing', "select id from intent_clearances where status = 'PROCESSING' and created_at < now()"],
  ['bank_payments_unposted', 'select payment_ref from bank_payments where posted_at is null and created_at < now() order by created_at'],
])('the sweep finds unfinished rows through %s', async (index, query) => {
  expect(await plan(query)).toContain(index);
});
