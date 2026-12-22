/** What must be true of an organization once callers have retried and the jobs have run. */
import { sql, type SQL } from 'drizzle-orm';
import { expect } from 'vitest';
import { healthy, ledger, store } from './world';

/** `ended` names clearances whose unlock was taken away on purpose, so that nothing more can be charged. */
export async function sound(orgId: string, { ended = [] as string[] } = {}): Promise<void> {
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
  // Approved, still in date and never tried: the unlock must be there for the charge.
  const waiting = await healthy.db.execute(sql`select c.token, i.id from virtual_cards c join intent_clearances i on i.id = c.clearance_id
    where i.org_id = ${orgId} and i.status = 'APPROVED' and i.expires_at > now() and c.status = 'ACTIVE'
    and not exists (select 1 from card_transactions t where t.clearance_id = i.id)
    and not exists (select 1 from authorization_refusals r where r.clearance_id = i.id)`);
  for (const { token, id } of waiting.rows as { token: string; id: string }[]) {
    if (ended.includes(id)) continue;
    expect(await store.get(token), 'an approved card with no unlock').toBeDefined();
  }
  await none('a denied or rejected clearance with an active card', sql`select c.id from virtual_cards c
    join intent_clearances i on i.id = c.clearance_id
    where i.org_id = ${orgId} and i.status in ('DENIED', 'REJECTED') and c.status = 'ACTIVE'`);
  await none('a clearance charged twice', sql`select clearance_id from card_transactions
    where org_id = ${orgId} and state = 'AUTHORIZED' group by clearance_id having count(*) > 1`);
}
