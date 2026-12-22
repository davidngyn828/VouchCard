import { randomUUID } from 'node:crypto';
import { cardTransactions, virtualCards } from '@vouchcard/db';
import { TEST_REDIS_URL } from '@vouchcard/db/testing';
import { createRedis } from '@vouchcard/unlock-store';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { mortal } from './mortal';
import { sound } from './sound';
import { everyStop, gatekeeper, healthy, jobs, settlement, store, USD, webhook, world, type World } from './world';

const cardsOf = (w: World) => healthy.db.select().from(virtualCards).where(eq(virtualCards.orgId, w.orgId));
const openCards = async (w: World) => (await cardsOf(w)).filter((card) => card.status === 'ACTIVE').length;
const txOf = async (txId: string) =>
  (await healthy.db.select().from(cardTransactions).where(eq(cardTransactions.issuerTxId, txId)))[0];

/** Told approved: the card it was given can be charged. */
async function usable(view: { status: string; cardToken?: string }) {
  if (view.status === 'APPROVED') expect(await store.get(view.cardToken!)).toBeDefined();
}

const interrupted = { status: 'DENIED', reasons: ['INTERRUPTED'] };

describe('a service stopped during a purchase', () => {
  test('a clearance approved outright', async () => {
    const stops = await everyStop(async (m) => {
      const w = await world();
      const body = w.request(40);
      let told: any;
      return {
        act: () => w.clear(gatekeeper(m), body),
        recover: async () => {
          const app = gatekeeper(healthy);
          told = await w.clear(app, body);
          if (told.status === 409) {
            await jobs(6);
            told = await w.clear(app, body);
          }
          if (told.body.status === 'DENIED') {
            expect(told.body).toMatchObject(interrupted);
            expect(await openCards(w)).toBe(0);
            told = await w.clear(app, { ...body, idempotencyKey: randomUUID() });
          }
          await jobs(20);
        },
        check: async () => {
          expect(told.body.status).toBe('APPROVED');
          await usable(told.body);
          expect(await openCards(w)).toBe(1);
          await sound(w.orgId);
        },
      };
    });
    expect(stops).toBeGreaterThanOrEqual(4);
  });

  test('a clearance denied because Redis is away', async () => {
    const gone = createRedis(TEST_REDIS_URL);
    await gone.connect();
    gone.disconnect();
    await everyStop(async (m) => {
      const w = await world();
      const body = w.request(40);
      return {
        act: () => w.clear(gatekeeper({ db: m.db, redis: gone }), body),
        recover: () => jobs(6),
        check: async () => {
          const told = await w.clear(gatekeeper(healthy), body);
          expect(told.body.status).toBe('DENIED');
          expect(await openCards(w)).toBe(0);
          await sound(w.orgId);
        },
      };
    });
  });

  test('a clearance held for a person', async () => {
    await everyStop(async (m) => {
      const w = await world({ approvalOver: 50 });
      const body = w.request(60);
      let told: any;
      return {
        act: () => w.clear(gatekeeper(m), body),
        recover: async () => {
          const app = gatekeeper(healthy);
          told = await w.clear(app, body);
          if (told.status === 409) {
            await jobs(6);
            told = await w.clear(app, body);
          }
          if (told.body.status === 'DENIED') {
            expect(told.body).toMatchObject(interrupted);
            told = await w.clear(app, { ...body, idempotencyKey: randomUUID() });
          }
        },
        check: async () => {
          expect(told.body.status).toBe('PENDING_APPROVAL');
          expect(await openCards(w)).toBe(0);
          await sound(w.orgId);
        },
      };
    });
  });

  test("a person's approval", async () => {
    const stops = await everyStop(async (m) => {
      const w = await world({ approvalOver: 50 });
      const app = gatekeeper(healthy);
      const id = (await w.clear(app, w.request(60))).body.clearanceId;
      let told: any;
      return {
        act: () => w.decide(gatekeeper(m), id, 'APPROVE'),
        recover: async () => {
          await w.decide(app, id, 'APPROVE');
          await jobs(20);
          told = await w.read(app, id);
        },
        check: async () => {
          if (told.status !== 'APPROVED') {
            expect(told).toMatchObject(interrupted);
            expect(await openCards(w)).toBe(0);
          }
          await usable(told);
          await sound(w.orgId);
        },
      };
    });
    expect(stops).toBeGreaterThanOrEqual(3);
  });

  test("a person's rejection", async () => {
    await everyStop(async (m) => {
      const w = await world({ approvalOver: 50 });
      const app = gatekeeper(healthy);
      const id = (await w.clear(app, w.request(60))).body.clearanceId;
      return {
        act: () => w.decide(gatekeeper(m), id, 'REJECT'),
        recover: async () => {
          await w.decide(app, id, 'REJECT');
          await jobs(20);
        },
        check: async () => {
          expect((await w.read(app, id)).status).toBe('REJECTED');
          expect(await cardsOf(w)).toEqual([]);
          await sound(w.orgId);
        },
      };
    });
  });

  test('a card authorization the issuer asks about again', async () => {
    const stops = await everyStop(async (m) => {
      const w = await world();
      const txId = `tx_${randomUUID()}`;
      const body = w.authorization(await w.approved(40), txId, 40);
      let told: any;
      return {
        act: () => w.charge(webhook(m), body),
        recover: async () => {
          told = (await w.charge(webhook(healthy), body)).body;
          await jobs(20);
          expect((await w.charge(webhook(healthy), body)).body.result).toBe(told.result);
        },
        check: async () => {
          const approved = told.result === 'APPROVED';
          expect((await txOf(txId))?.state === 'AUTHORIZED').toBe(approved);
          expect((await w.balances()).held).toBe(approved ? 40n * USD : 0n);
          await sound(w.orgId);
        },
      };
    });
    expect(stops).toBeGreaterThanOrEqual(3);
  });

  test('an approval the issuer never follows up is held until it expires', async () => {
    const w = await world();
    const m = await mortal();
    const txId = `tx_${randomUUID()}`;
    const body = w.authorization(await w.approved(40), txId, 40);
    // The approval is saved (claim, marker, hold, approval) and the answer is never sent.
    m.dieAfter(4);
    await w.charge(webhook(m), body).catch(() => {});
    expect(m.dead()).toBe(true);
    await m.close();
    expect((await txOf(txId))!.state).toBe('AUTHORIZED');
    await jobs(20);
    expect((await w.balances()).held).toBe(40n * USD);
    await jobs(8 * 24 * 60);
    expect((await w.balances()).held).toBe(0n);
    await sound(w.orgId);
  });

  test('a card authorization the issuer gives up on and takes back', async () => {
    await everyStop(async (m) => {
      const w = await world();
      const card = await w.approved(40);
      const txId = `tx_${randomUUID()}`;
      return {
        act: () => w.charge(webhook(m), w.authorization(card, txId, 40)),
        recover: async () => {
          const reversal = { type: 'reversal', event_id: `ev_${randomUUID()}`, card_token: card.cardToken, authorization_id: txId };
          expect((await w.send(settlement(healthy), reversal)).status).toBe(200);
          await jobs(20);
        },
        check: async () => {
          expect(await w.balances()).toMatchObject({ held: 0n, owed: 0n });
          await sound(w.orgId);
        },
      };
    });
  });
});
