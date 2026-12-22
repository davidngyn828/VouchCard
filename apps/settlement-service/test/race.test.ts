import { cardEvents } from '@vouchcard/db';
import { authorize, type Deps } from '@vouchcard/jit-auth-engine';
import { simulatedIssuer } from '@vouchcard/rail-adapters';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { db, SECRET, store, world } from './helpers';

/** Each step of the card webhook that settlement can slip in front of. */
const moments: [string, (d: Deps, event: () => Promise<unknown>) => Partial<Deps>][] = [
  ['between the card check and the claim', (d, event) => ({
    store: { ...d.store, claim: async (token, txId) => { await event(); return d.store.claim(token, txId); } },
  })],
  ['after the pending row, before the approval', (d, event) => ({
    ledger: { ...d.ledger, reserveHold: async (op) => { await event(); return d.ledger.reserveHold(op); } },
  })],
];

test.each(moments)('an early capture %s does not give the card a second charge', async (_name, inject) => {
  const w = await world();
  const c = await w.card();
  const base: Deps = { db, ledger: w.ledger, store, secret: SECRET };
  const event = () => w.send(w.capture(c, w.txId(), 100));
  const answer = await authorize(
    { ...base, ...inject(base, event) },
    simulatedIssuer.parseAuthorization(w.authRequest(c.token, w.txId()))!,
  );
  expect(answer.result).toBe('DECLINED');
  expect(await w.balances()).toEqual({ held: 0n, owed: 100n });
  await w.expectSpent(100n);
});

test('an unmatched event keeps the card token, so a person can trace it', async () => {
  const w = await world();
  const token = `tok_${'1'.repeat(64)}`;
  const body = w.refund({ token }, 5);
  await w.send(body);
  const [row] = await db.select().from(cardEvents).where(eq(cardEvents.eventId, body.event_id));
  expect(row!.payload).toMatchObject({ card_token: token });
});
