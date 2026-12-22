/** What must be true of an organization once callers have retried and the jobs have run. */
import { sql, type SQL } from 'drizzle-orm';
import { expect } from 'vitest';
import { healthy, ledger } from './world';

export async function sound(orgId: string): Promise<void> {
  const balances = await ledger.getBalances(orgId);
  expect(balances, 'stored balances match the ledger entries').toEqual(await ledger.entryTotals(orgId));
  expect(balances.limit, 'limit = available + holds + receivables')
    .toBe(balances.available + balances.held + balances.receivable);

  const none = async (what: string, query: SQL) => expect((await healthy.db.execute(query)).rows, what).toEqual([]);
  await none('a clearance left processing', sql`select id from intent_clearances where org_id = ${orgId} and status = 'PROCESSING'`);
  await none('an authorization left pending', sql`select id from card_transactions where org_id = ${orgId} and state = 'PENDING'`);
  await none('a payment left received', sql`select id from payments where org_id = ${orgId} and state = 'RECEIVED'`);
  await none('a card event not posted', sql`select event_id from card_events where outcome is null
    and payload ->> 'card_token' in (select token from virtual_cards where org_id = ${orgId})`);
  await none('a repayment not posted', sql`select payment_ref from bank_payments b where org_id = ${orgId} and not exists (
    select 1 from ledger_transactions l where l.org_id = b.org_id and l.idempotency_key = 'bank:' || b.payment_ref)`);
  await none('a hold nothing will close', sql`select id from holds h where org_id = ${orgId} and status = 'OPEN'
    and not exists (select 1 from card_transactions t where t.hold_id = h.id and t.state = 'AUTHORIZED')
    and not exists (select 1 from payments p where p.hold_id = h.id and p.state = 'SIGNED')`);
  await none('a clearance charged twice', sql`select clearance_id from card_transactions
    where org_id = ${orgId} and state = 'AUTHORIZED' group by clearance_id having count(*) > 1`);
}
