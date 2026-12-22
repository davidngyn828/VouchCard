import { randomUUID } from 'node:crypto';
import { payments as paymentRows, statements } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { simulatedChain } from '@vouchcard/rail-adapters';
import { issueOrgStatements } from '@vouchcard/statements';
import { resolvePayments } from '@vouchcard/workflows/payments';
import { sweep } from '@vouchcard/workflows/sweep';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { mortal } from './mortal';
import { sound } from './sound';
import {
  billing, everyStop, gatekeeper, healthy, jobs, payments, settlement, USD, webhook, world, type World,
} from './world';

const later = (minutes: number) => () => new Date(Date.now() + minutes * 60_000);
const held = (dollars: bigint, owed: bigint) => ({ held: dollars * USD, owed: owed * USD });
/** Whether the sender hears nothing and sends it again, or never sends it again. */
const SENDERS = [['sent again', true], ['never sent again', false]] as const;

type Event = [string, 'capture' | 'reversal' | 'refund', object, { held: bigint; owed: bigint }];
const EVENTS: Event[] = [
  ['a full capture', 'capture', { amount_cents: 10_000 }, held(0n, 100n)],
  ['a partial capture', 'capture', { amount_cents: 3_000, final: false }, held(70n, 30n)],
  ['a reversal', 'reversal', {}, held(0n, 0n)],
  ['a refund', 'refund', { amount_cents: 4_000 }, held(0n, 60n)],
];

describe.each(SENDERS)('a service stopped while money moves, the message %s', (_name, again) => {
  test.each(EVENTS)('%s', async (_what, type, over, expected) => {
    await everyStop(async (m) => {
      const w = await world();
      const purchase = await w.held(100);
      if (type === 'refund') await w.send(settlement(healthy), purchase.event('capture', { amount_cents: 10_000 }));
      const event = purchase.event(type, over);
      return {
        act: () => w.send(settlement(m), event),
        recover: async () => {
          if (again) expect((await w.send(settlement(healthy), event)).status).toBe(200);
          await jobs(20);
          if (again) await w.send(settlement(healthy), event);
        },
        check: async () => {
          expect(await w.balances()).toMatchObject(expected);
          // A partly captured hold is still waiting for the rest.
          await sound(w.orgId);
        },
      };
    });
  });

  test('a bank repayment', async () => {
    const stops = await everyStop(async (m) => {
      const w = await world();
      const purchase = await w.held(100);
      await w.send(settlement(healthy), purchase.event('capture', { amount_cents: 10_000 }));
      const bank = { payment_ref: randomUUID(), org_id: w.orgId, amount_cents: 10_000 };
      return {
        act: () => w.repay(billing(m), bank),
        recover: async () => {
          if (again) expect((await w.repay(billing(healthy), bank)).status).toBe(200);
          await jobs(20);
        },
        check: async () => {
          expect(await w.balances()).toMatchObject(held(0n, 0n));
          await sound(w.orgId);
        },
      };
    });
    // The claim, the posting and the mark that it was posted.
    expect(stops).toBe(3);
  });
});

const rows = (w: World) => healthy.db.select().from(paymentRows).where(eq(paymentRows.orgId, w.orgId));

describe.each([['collects', true], ['never collects', false]] as const)('a micro-payment whose seller %s', (_name, collects) => {
  test('the payment service stopped while making it', async () => {
    const stops = await everyStop(async (m) => {
      const w = await world();
      const purchase = w.micro(4_000n);
      let told: any;
      return {
        act: () => w.pay(payments(m), purchase.body),
        recover: async () => {
          const app = payments(healthy);
          told = (await w.pay(app, purchase.body));
          // Still marked as being made: the job gives it up, and the agent starts a new one.
          if (told.status === 409) {
            await jobs(6);
            expect((await w.pay(app, purchase.body)).body.state).toBe('FREED');
            told = await w.pay(app, { ...purchase.body, idempotencyKey: randomUUID() });
          }
          expect(told.body.state).toBe('SIGNED');
          if (collects) await purchase.settle(told.body.paymentSignature);
          await jobs(20);
        },
        check: async () => {
          expect(await w.balances()).toMatchObject({ held: 0n, owed: collects ? 4_000n : 0n });
          await sound(w.orgId);
        },
      };
    });
    expect(stops).toBe(3);
  });

  test('the job stopped while settling it', async () => {
    await everyStop(async (m) => {
      await jobs(20); // Nothing left over from other cases for the job to work on.
      const w = await world();
      const purchase = w.micro(4_000n);
      const told = await w.pay(payments(healthy), purchase.body);
      if (collects) await purchase.settle(told.body.paymentSignature);
      return {
        act: () => resolvePayments({ db: m.db, ledger: createLedger({ db: m.db }), chain: simulatedChain(m.db), now: later(20) }),
        recover: () => jobs(20),
        check: async () => {
          expect((await rows(w))[0]!.state).toBe(collects ? 'PAID' : 'FREED');
          expect(await w.balances()).toMatchObject({ held: 0n, owed: collects ? 4_000n : 0n });
          await sound(w.orgId);
        },
      };
    });
  });
});

describe('the background jobs stopped', () => {
  test('issuing a statement', async () => {
    await everyStop(async (m) => {
      const w = await world();
      const purchase = await w.held(100);
      await w.send(settlement(healthy), purchase.event('capture', { amount_cents: 10_000 }));
      const nextMonth = later(45 * 24 * 60)();
      return {
        act: () => issueOrgStatements(m.db, w.orgId, nextMonth),
        recover: async () => void (await issueOrgStatements(healthy.db, w.orgId, nextMonth)),
        check: async () => {
          const issued = await healthy.db.select().from(statements).where(eq(statements.orgId, w.orgId));
          // One statement for each month that has ended, none twice.
          expect(new Set(issued.map((s) => s.month)).size).toBe(issued.length);
          expect(issued.length).toBeGreaterThanOrEqual(1);
          expect(issued.every((s) => s.closingMicros === 100n * USD)).toBe(true);
          await sound(w.orgId);
        },
      };
    });
  });

  test('halfway through cleaning up after other stops', async () => {
    /** A service that stops just after its `n`th write of this piece of work. */
    const broken = async (n: number, work: (m: Awaited<ReturnType<typeof mortal>>) => Promise<unknown>) => {
      const m = await mortal();
      m.dieAfter(n);
      await work(m).catch(() => {});
      expect(m.dead()).toBe(true);
      await m.close();
    };
    const stops = await everyStop(async (m) => {
      await jobs(20);
      const w = await world();
      // An authorization with its hold placed and no answer recorded.
      const card = await w.approved(40);
      await broken(2, (x) => w.charge(webhook(x), w.authorization(card, `tx_${randomUUID()}`, 40)));
      // A purchase request cut off after its card was made.
      await broken(3, (x) => w.clear(gatekeeper(x), w.request(20)));
      // A capture and a repayment saved and never posted.
      const first = await w.held(100);
      await broken(1, (x) => w.send(settlement(x), first.event('capture', { amount_cents: 10_000 })));
      const second = await w.held(50);
      await w.send(settlement(healthy), second.event('capture', { amount_cents: 5_000 }));
      await broken(1, (x) => w.repay(billing(x), { payment_ref: randomUUID(), org_id: w.orgId, amount_cents: 5_000 }));
      return {
        act: () => sweep({ db: m.db, ledger: createLedger({ db: m.db }), now: later(20) }),
        recover: () => jobs(20),
        check: async () => {
          expect(await w.balances()).toMatchObject(held(0n, 100n));
          await sound(w.orgId);
        },
      };
    });
    expect(stops).toBeGreaterThanOrEqual(5);
  });
});
