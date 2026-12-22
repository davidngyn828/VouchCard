import { authorizationRefusals, cardTransactions, createDb, intentClearances, virtualCards } from '@vouchcard/db';
import { TEST_PROXY_URL } from '@vouchcard/db/testing';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { db, redis, site, USD, world } from './helpers';

const checkout = (shop: string, total = '60.00') => `${shop}/token-checkout?total=${total}`;
const notAttempted = (reason: string) => ({ status: 'not_attempted', reasons: [reason] });
const paid = { status: 'paid' };

/** A refusal on record for a clearance, as the card webhook leaves one. */
async function refuse(w: Awaited<ReturnType<typeof world>>, clearanceId: string) {
  const [card] = await db.select().from(virtualCards).where(eq(virtualCards.clearanceId, clearanceId));
  await db.insert(authorizationRefusals).values({
    orgId: w.orgId, cardId: card!.id, clearanceId, issuerProvider: 'simulated', issuerTxId: `tx_${clearanceId}`,
    reasons: ['OVER_MAXIMUM'], amountMicros: 99n * USD,
  });
}

describe('tokenized checkout', () => {
  test('pays a cleared purchase and lands on the ledger', async () => {
    const w = await world();
    const id = await w.clear(60);
    expect(await w.pay(id, checkout(w.shop))).toEqual(paid);
    expect(await w.txRows()).toMatchObject([{ clearanceId: id, state: 'AUTHORIZED', amountMicros: 60n * USD }]);
    await expect.poll(async () => (await w.holdRows()).map((h) => h.capturedMicros)).toEqual([60n * USD]);
    expect(await w.leaks()).toEqual([]);
  });

  test.each<[string, (shop: URL) => string]>([
    ['a shop the user never listed', () => ''],
    ['the shop as a user name', (shop) => `http://${shop.host}@evil.example/token-checkout`],
    ['another port', (shop) => `http://127.0.0.1:${Number(shop.port) + 1}/token-checkout`],
    ['localhost for 127.0.0.1', (shop) => `http://localhost:${shop.port}/token-checkout?total=60.00`],
  ])('%s is not attempted', async (_name, address) => {
    const other = await site();
    const w = await world();
    const unlisted = address(new URL(w.shop));
    const id = await w.clear(60, unlisted || other.origin);
    expect(await w.pay(id, unlisted || `${other.origin}/pay`)).toEqual(notAttempted('NOT_LISTED_SHOP'));
    expect(other.received).toEqual([]);
    expect(await w.txRows()).toEqual([]);
  });

  test('an empty list pays nothing', async () => {
    const w = await world({ listShop: false });
    expect(await w.pay(await w.clear(60), checkout(w.shop))).toEqual(notAttempted('NOT_LISTED_SHOP'));
    expect(await w.txRows()).toEqual([]);
  });

  test('a listed shop that is not the cleared one is the wrong origin', async () => {
    const other = await site();
    const w = await world({ shops: [other.origin] });
    const id = await w.clear(60);
    expect(await w.pay(id, `${other.origin}/pay`)).toEqual(notAttempted('WRONG_ORIGIN'));
    expect(await w.pay(id, checkout(w.shop.replace('//', '//user@')))).toEqual(notAttempted('WRONG_ORIGIN'));
    expect(other.received).toEqual([]);
    expect(await w.pay(await w.clear(61, 'not an address'), checkout(w.shop))).toEqual(notAttempted('WRONG_ORIGIN'));
  });

  // Two addresses that cannot be read are not the same address.
  test.each(['acme.example', 'https://someone@acme.example/', ''])(
    'a clearance for %j pays no listed shop, whatever the address says', async (merchantUrl) => {
      const w = await world();
      const id = await w.clear(60, merchantUrl || 'x');
      expect(await w.pay(id, checkout(w.shop.replace('//', '//x@')))).toEqual(notAttempted('WRONG_ORIGIN'));
      expect(await w.txRows()).toEqual([]);
    });

  test('declined is final: nothing can charge the clearance afterwards', async () => {
    let w: Awaited<ReturnType<typeof world>>;
    let cardToken = '';
    const charge = async (total: string) => {
      const response = await fetch(`${w.shop}/token-checkout?total=${total}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cardToken }),
      });
      return (await response.json()) as { result: string };
    };
    // A shop that asks for too much, and keeps the token to try the right amount later.
    const greedy = await site(async (r) => {
      cardToken = JSON.parse(r.body).cardToken;
      await charge('99.00');
      return {};
    });
    w = await world({ shops: [greedy.origin] });
    const id = await w.clear(60, greedy.origin);
    expect(await w.pay(id, `${greedy.origin}/pay`)).toEqual({ status: 'declined', reasons: ['OVER_MAXIMUM'] });
    expect(await charge('60.00')).toEqual({ result: 'DECLINED' });
    expect((await w.txRows()).filter((t) => t.state === 'AUTHORIZED')).toEqual([]);
  });

  test('declined is not said while another attempt on the card is in progress', async () => {
    const quiet = await site();
    const w = await world({ shops: [quiet.origin], deps: (d) => ({ waitMs: 300, store: { ...d.store, revoke: async () => false } }) });
    const id = await w.clear(60, quiet.origin);
    await refuse(w, id);
    expect(await w.pay(id, `${quiet.origin}/pay`)).toEqual({ status: 'unknown' });
  });

  test('once something was sent, a failure never says not attempted', async () => {
    const quiet = await site();
    const w = await world({ shops: [quiet.origin], deps: () => ({ waitMs: 200 }) });
    const id = await w.clear(60, quiet.origin);
    expect(await w.pay(id, `${quiet.origin}/pay`)).toEqual({ status: 'unknown' });
    const down = () => Promise.reject(new Error('down'));
    const broken = await w.newProxy({ redis: { exists: down, set: down } as never });
    expect(await w.pay(id, `${quiet.origin}/pay`, 'token', broken)).toEqual({ status: 'unknown' });
    const noUnlocks = await w.newProxy({ store: { get: down, revoke: down } as never });
    expect(await w.pay(id, `${quiet.origin}/pay`, 'token', noUnlocks)).toEqual({ status: 'unknown' });
    expect(quiet.received).toHaveLength(1);
  });

  test("another agent's, a waiting and an expired clearance are not attempted", async () => {
    const w = await world({ approvalOver: 100 });
    const stranger = await world();
    expect(await w.pay(await stranger.clear(60), checkout(w.shop))).toEqual(notAttempted('NO_SUCH_CLEARANCE'));
    expect(await w.pay(await w.clear(200), checkout(w.shop))).toEqual(notAttempted('NOT_APPROVED'));

    const late = await w.clear(60);
    await db.update(intentClearances).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(intentClearances.id, late));
    expect(await w.pay(late, checkout(w.shop))).toEqual(notAttempted('EXPIRED'));
    expect(await w.txRows()).toEqual([]);
  });

  test('paying again answers paid, with one charge', async () => {
    const w = await world();
    const id = await w.clear(60);
    expect(await w.pay(id, checkout(w.shop))).toEqual(paid);
    expect(await w.pay(id, checkout(w.shop))).toEqual(paid);
    expect(await w.pay(id, checkout(w.shop), 'autofill')).toEqual(paid);
    expect(await w.txRows()).toHaveLength(1);
  });

  test('over the maximum comes back declined, and a second call sends nothing', async () => {
    const w = await world();
    const id = await w.clear(60);
    const declined = { status: 'declined', reasons: ['OVER_MAXIMUM'] };
    expect(await w.pay(id, checkout(w.shop, '62.00'))).toEqual(declined);
    expect(await w.pay(id, checkout(w.shop))).toEqual(declined);
    expect(await w.txRows()).toEqual([]);
  });

  test('ten calls at once charge once', async () => {
    const w = await world();
    const id = await w.clear(60);
    const results = await Promise.all(Array.from({ length: 10 }, () => w.pay(id, checkout(w.shop))));
    expect(results).toEqual(Array.from({ length: 10 }, () => paid));
    expect(await w.txRows()).toHaveLength(1);
  });

  test('a proxy started again does not send again', async () => {
    const quiet = await site();
    const w = await world({ shops: [quiet.origin], deps: () => ({ waitMs: 200 }) });
    const id = await w.clear(60, quiet.origin);
    expect(await w.pay(id, `${quiet.origin}/pay`)).toEqual({ status: 'unknown' });
    expect(await w.pay(id, `${quiet.origin}/pay`, 'token', await w.newProxy())).toEqual({ status: 'unknown' });
    expect(quiet.received).toHaveLength(1);
    expect(quiet.received[0]!.method).toBe('POST');
    expect(Object.keys(JSON.parse(quiet.received[0]!.body))).toEqual(['cardToken']);
  });

  /** Past its five minutes: the clearance has expired and its unlock is gone. */
  async function expire(clearanceId: string) {
    await db.update(intentClearances).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(intentClearances.id, clearanceId));
    const [card] = await db.select().from(virtualCards).where(eq(virtualCards.clearanceId, clearanceId));
    await redis.del(`vouch:unlock:${card!.token}`);
    return card!;
  }

  test('sent but never charged is said to be so once the clearance has run out', async () => {
    const quiet = await site();
    const w = await world({ shops: [quiet.origin], deps: () => ({ waitMs: 200 }) });
    const id = await w.clear(60, quiet.origin);
    expect(await w.pay(id, `${quiet.origin}/pay`)).toEqual({ status: 'unknown' });
    await expire(id);
    expect(await w.pay(id, `${quiet.origin}/pay`)).toEqual({ status: 'declined', reasons: ['NOT_CHARGED'] });
    expect(quiet.received).toHaveLength(1);
  });

  test('it is not said while an authorization is still being decided', async () => {
    const quiet = await site();
    const w = await world({ shops: [quiet.origin], deps: () => ({ waitMs: 200 }) });
    const id = await w.clear(60, quiet.origin);
    await w.pay(id, `${quiet.origin}/pay`);
    const card = await expire(id);
    await db.insert(cardTransactions).values({
      orgId: w.orgId, cardId: card.id, clearanceId: id, issuerProvider: 'simulated', issuerTxId: `tx_${id}`, state: 'PENDING',
      fingerprint: 'f', mcc: '5734', merchantDescriptor: 'ACME SUPPLIES', amountMicros: 60n * USD, payload: {},
    });
    expect(await w.pay(id, `${quiet.origin}/pay`)).toEqual({ status: 'unknown' });
  });

  test.each([['was sent', true], ['was not sent', false]])('a reversed charge is not paid, whether the proxy %s', async (_name, sent) => {
    const w = await world();
    const id = await w.clear(60);
    const [card] = await db.select().from(virtualCards).where(eq(virtualCards.clearanceId, id));
    const tx = `tx_${id}`;
    expect((await w.webhook('auth', {
      type: 'authorization.request', transaction_id: tx, card_token: card!.token, amount_cents: 6000, currency: 'USD',
      merchant: { descriptor: 'ACME SUPPLIES', mcc: '5734' },
    })).result).toBe('APPROVED');
    if (sent) await redis.set(`vouch:sent:${id}`, '1', 'EX', 60);
    // Approved and held: paid, until it is taken back.
    expect(await w.pay(id, checkout(w.shop))).toEqual(paid);
    await w.webhook('events', { type: 'reversal', event_id: `ev_${id}`, card_token: card!.token, authorization_id: tx });
    expect(await w.pay(id, checkout(w.shop))).toEqual({ status: 'declined', reasons: ['REVERSED'] });
  });

  test('the database user the proxy connects as can only read what it needs', async () => {
    const proxy = createDb(TEST_PROXY_URL, 1);
    const query = (text: string) => proxy.db.execute(sql.raw(text)).then(() => 'allowed', () => 'refused');
    for (const table of ['intent_clearances', 'virtual_cards', 'card_transactions', 'authorization_refusals', 'agent_identities', 'principal_keys', 'holds', 'card_events']) {
      expect(await query(`select 1 from ${table} limit 1`), table).toBe('allowed');
      expect(await query(`delete from ${table} where false`), table).toBe('refused');
    }
    expect(await query('select 1 from ledger_entries limit 1')).toBe('refused');
    expect(await query('update virtual_cards set status = status where false')).toBe('refused');
    expect(await query('create table proxy_was_here (x int)')).toBe('refused');
    await proxy.close();
  });

  test('a redirect is not followed with the token', async () => {
    const elsewhere = await site();
    const redirects = await site(() => ({ status: 307, headers: { location: elsewhere.origin } }));
    const w = await world({ shops: [redirects.origin], deps: () => ({ waitMs: 200 }) });
    expect(await w.pay(await w.clear(60, redirects.origin), `${redirects.origin}/pay`)).toEqual({ status: 'unknown' });
    expect(elsewhere.received).toEqual([]);
  });

  test('with Redis down nothing is sent', async () => {
    const quiet = await site();
    const down = () => Promise.reject(new Error('down'));
    const w = await world({
      shops: [quiet.origin],
      deps: (d) => ({ redis: { exists: down, set: down } as never, store: { ...d.store, get: down } }),
    });
    // Whether it was sent before cannot be known, so the answer is not "not attempted".
    expect(await w.pay(await w.clear(60, quiet.origin), `${quiet.origin}/pay`)).toEqual({ status: 'unknown' });
    expect(quiet.received).toEqual([]);
  });

  test('refuses a request the agent did not sign', async () => {
    const w = await world();
    const response = await fetch(`${w.proxy}/v1/checkouts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clearanceId: await w.clear(60), checkoutUrl: checkout(w.shop), method: 'token' }),
    });
    expect(response.status).toBe(401);
    expect(await w.txRows()).toEqual([]);
  });
});
