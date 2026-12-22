import { payments } from '@vouchcard/db';
import { NotFoundError, type Ledger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate, type Mandate } from '@vouchcard/mandate-dsl';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import type { Deps } from '../src/app';
import { signPayment } from '@vouchcard/rail-adapters';
import { db, walletKey, world } from './helpers';
import { seller } from './seller';

describe('POST /v1/payments', () => {
  test('pays: a header the seller accepts, and a hold for the amount', async () => {
    const w = await world();
    const shop = seller(db);
    const response = await w.post(w.body(shop.required));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      paymentId: expect.any(String), state: 'SIGNED', reasons: [], paymentSignature: expect.any(String),
    });
    expect(await shop.settle(response.json().paymentSignature)).toBe(true);
    await w.expectHeld(4000n);
    expect((await w.rows())[0]).toMatchObject({ state: 'SIGNED', payTo: shop.payTo, amountMicros: 4000n, holdId: expect.any(String) });
  });

  test('the signature lasts no longer than five minutes, or less if the seller says so', async () => {
    const w = await world();
    for (const [timeout, lifetime] of [[10_000, 300], [20, 20]] as const) {
      const before = Math.floor(Date.now() / 1000);
      const { paymentSignature } = (await w.post(w.body(seller(db, 4000n, { timeout }).required))).json();
      const { authorization } = JSON.parse(Buffer.from(paymentSignature, 'base64').toString()).payload;
      expect(Number(authorization.validBefore) - before).toBeGreaterThanOrEqual(lifetime);
      expect(Number(authorization.validBefore) - before).toBeLessThanOrEqual(lifetime + 2);
    }
  });

  test.each<[string, bigint, Partial<Mandate>, bigint?]>([
    ['OVER_CEILING', 1_000_001n, {}],
    ['OVER_PER_TX', 4000n, { max_per_tx: '3999' }],
    ['OVER_DAILY', 4000n, { daily_limit: '3999' }],
    ['EXPIRED', 4000n, { expires_at: '2020-01-01T00:00:00Z' }],
    ['MICRO_NOT_ALLOWED', 4000n, { allowed_mccs: ['4511'] }],
    ['NEEDS_APPROVAL', 4000n, { escalation: { first_time_merchant: true } }],
    ['NEEDS_APPROVAL', 4000n, { escalation: { amount_over: '3999' } }],
    ['INSUFFICIENT_CREDIT', 4000n, {}, 3999n],
  ])('refuses %s with no hold and no header', async (reason, amount, mandate, limit) => {
    const w = await world({ mandate, limit });
    const response = await w.post(w.body(seller(db, amount).required));
    expect(response.json()).toMatchObject({ state: 'REFUSED', reasons: expect.arrayContaining([reason]) });
    expect(response.json().paymentSignature).toBeUndefined();
    await w.expectHeld(0n);
    expect((await w.rows())[0]).toMatchObject({ state: 'REFUSED', header: null });
  });

  test('a mandate that is revoked, unknown or another agent’s is refused', async () => {
    const w = await world();
    const otherKeys = generateKeyPair();
    const otherDid = `did:example:${randomUUID()}`;
    await w.ledger.registerAgent({ orgId: w.orgId, did: otherDid, name: 'b', publicKeyPem: otherKeys.publicKeyPem });
    const theirs = await w.post(w.body(), { did: otherDid, keys: otherKeys });
    expect(theirs.json()).toMatchObject({ state: 'REFUSED', reasons: ['MANDATE_NOT_FOUND'] });
    const unknown = await w.post(w.body(undefined, { mandateId: randomUUID() }));
    expect(unknown.json().reasons).toEqual(['MANDATE_NOT_FOUND']);
    await w.ledger.revokeMandate({ orgId: w.orgId, mandateId: w.mandateId });
    expect((await w.post(w.body())).json().reasons).toContain('REVOKED');
    await w.expectHeld(0n);
  });

  test('a listed or already paid seller is not first-time', async () => {
    const listed = `0x${'a1'.repeat(20)}`;
    const w = await world({ mandate: { escalation: { first_time_merchant: true }, allowed_payees: [listed] } });
    // Case differences in the seller's terms do not matter.
    const mixed = seller(db, 4000n, { payTo: `0x${'A1'.repeat(20)}` });
    expect((await w.post(w.body(mixed.required))).json().state).toBe('SIGNED');

    const shop = seller(db);
    expect((await w.post(w.body(shop.required))).json().state).toBe('REFUSED');
    const [row] = (await w.rows()).filter((r) => r.state === 'SIGNED');
    await db.update(payments).set({ state: 'PAID' }).where(eq(payments.id, row!.id));
    const again = seller(db, 4000n, { payTo: listed });
    expect((await w.post(w.body(again.required))).json().state).toBe('SIGNED');
  });

  test('a seller paid before by this organization is known', async () => {
    const w = await world();
    const shop = seller(db);
    const first = (await w.post(w.body(shop.required))).json();
    await db.update(payments).set({ state: 'PAID' }).where(eq(payments.id, first.paymentId));
    const signed = signMandate(
      {
        version: 1, mandate_id: randomUUID(), principal_id: w.principalId, agent_did: w.did, max_per_tx: '5000000',
        daily_limit: '8000000', monthly_cap: '9000000', blocked_mccs: [], allowed_currencies: ['USD'],
        expires_at: '2099-01-01T00:00:00Z', semantic_objective: 'Buy data', escalation: { first_time_merchant: true },
      },
      w.principalKeys.privateKeyPem,
    );
    const { mandateId } = await w.ledger.registerMandate({ orgId: w.orgId, signed });
    expect((await w.post(w.body(shop.required, { mandateId }))).json().state).toBe('SIGNED');
    expect((await w.post(w.body(seller(db).required, { mandateId }))).json().state).toBe('REFUSED');
  });

  test('unusable terms, a bad body and a bad signature are turned away without a record', async () => {
    const w = await world();
    expect((await w.post(w.body('junk'))).statusCode).toBe(400);
    expect((await w.post({ ...w.body(), extra: 1 })).statusCode).toBe(400);
    expect((await w.post(w.body(), { keys: generateKeyPair() })).statusCode).toBe(401);
    expect(await w.rows()).toEqual([]);
  });

  test('the same key returns the same header; other terms are 409', async () => {
    const w = await world();
    const body = w.body();
    const first = (await w.post(body)).json();
    expect((await w.post(body)).json()).toEqual(first);
    expect((await w.post({ ...body, paymentRequired: seller(db).required })).statusCode).toBe(409);
    await w.expectHeld(4000n);
  });

  test('20 concurrent copies: one hold, one header', async () => {
    const w = await world();
    const body = w.body();
    const responses = await Promise.all(Array.from({ length: 20 }, () => w.post(body)));
    expect(responses.every((r) => r.statusCode === 200 || r.statusCode === 409)).toBe(true);
    const headers = responses.filter((r) => r.statusCode === 200).map((r) => r.json().paymentSignature);
    expect(headers.length).toBeGreaterThan(0);
    expect(new Set(headers).size).toBe(1);
    expect(await w.rows()).toHaveLength(1);
    await w.expectHeld(4000n);
  });

  test('concurrent payments cannot pass the daily limit', async () => {
    const w = await world({ mandate: { daily_limit: '20000' } });
    const responses = await Promise.all(Array.from({ length: 20 }, () => w.post(w.body())));
    expect(responses.filter((r) => r.json().state === 'SIGNED')).toHaveLength(5);
    await w.expectHeld(20_000n);
  });
});

/** A database whose write of the signed header fails, before or after it takes effect. */
const failingSave = (commits: boolean) =>
  new Proxy(db, {
    get(target, property) {
      if (property !== 'update') {
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (table: typeof payments) => {
        const builder = target.update(table);
        return {
          set: (values: { state: string; header?: string }) => {
            if (values.state !== 'SIGNED') return builder.set(values as never);
            return {
              where: (condition: never) => ({
                returning: async () => {
                  if (commits) await builder.set(values as never).where(condition);
                  throw new Error(`connection lost while saving ${values.header} ${walletKey}`);
                },
              }),
            };
          },
        };
      };
    },
  }) as typeof db;

const broken: [string, (ledger: Ledger) => Partial<Deps>][] = [
  ['the reserve throws', (ledger) => ({ ledger: { ...ledger, reserveMicroHold: async () => { throw new Error('down'); } } })],
  ['the reserve commits and then throws', (ledger) => ({
    ledger: { ...ledger, reserveMicroHold: async (op) => { await ledger.reserveMicroHold(op); throw new Error('down'); } },
  })],
  ['signing fails', () => ({ sign: async () => { throw new Error('no key'); } })],
  ['saving the header fails', () => ({ db: failingSave(false) })],
];

describe('failures', () => {
  test.each(broken)('%s: no header and no hold', async (_name, deps) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await world({ deps });
    const body = w.body();
    const response = await w.post(body);
    expect(response.statusCode).toBe(500);
    expect(response.body).toBe('{"error":"internal error"}');
    await w.expectHeld(0n);
    expect((await w.rows())[0]).toMatchObject({ state: 'FREED', header: null });
    expect((await w.post(body)).json().paymentSignature).toBeUndefined();
    log.mockRestore();
  });

  test('a save that committed but reported failure keeps its hold', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await world({ deps: () => ({ db: failingSave(true) }) });
    const body = w.body();
    expect((await w.post(body)).statusCode).toBe(500);
    await w.expectHeld(4000n);
    expect((await w.post(body)).json()).toMatchObject({ state: 'SIGNED', paymentSignature: expect.any(String) });
    log.mockRestore();
  });

  test('nothing secret is logged when the database fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await world({ deps: () => ({ db: failingSave(false) }) });
    await w.post(w.body());
    const logged = JSON.stringify(log.mock.calls);
    expect(log).toHaveBeenCalled();
    expect(logged).not.toContain(walletKey);
    expect(logged).not.toContain('eyJ');
    log.mockRestore();
  });
});

/** What the job does to a request it gives up on. */
const giveUp = (idempotencyKey: string) =>
  db.update(payments).set({ state: 'FREED' }).where(eq(payments.id, idempotencyKey.slice('x402:'.length)));

describe('racing the job', () => {
  test('a request that dies after the job gave it up leaves no hold', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await world({
      deps: (ledger) => ({
        ledger: {
          ...ledger,
          // Given up before the reserve lands, so the job had nothing to release.
          reserveMicroHold: async (op) => {
            await giveUp(op.idempotencyKey);
            await ledger.reserveMicroHold(op);
            throw new Error('died');
          },
        },
      }),
    });
    expect((await w.post(w.body())).statusCode).toBe(500);
    await w.expectHeld(0n);
    log.mockRestore();
  });

  test('a late request whose hold was already released answers FREED', async () => {
    let holdKey = '';
    const w = await world({
      deps: (ledger) => ({
        ledger: { ...ledger, reserveMicroHold: async (op) => { holdKey = op.idempotencyKey; return ledger.reserveMicroHold(op); } },
        sign: async (...args) => {
          await giveUp(holdKey);
          const orgId = w.orgId;
          const reserved = await ledger.findOperation({ orgId, idempotencyKey: holdKey });
          // As the sweep would, under its own key.
          await ledger.releaseHold({ orgId, idempotencyKey: `orphan:${reserved!.holdId}`, holdId: reserved!.holdId! });
          return signPayment(...args);
        },
      }),
    });
    const response = await w.post(w.body());
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ state: 'FREED' });
    expect(response.json().paymentSignature).toBeUndefined();
    await w.expectHeld(0n);
  });

  test('a ledger lookup that fails is an error, never a refusal with a guessed reason', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = await world({
      deps: (ledger) => ({ ledger: { ...ledger, reserveMicroHold: async () => { throw new NotFoundError('mandate'); } } }),
    });
    expect((await w.post(w.body())).statusCode).toBe(500);
    expect((await w.rows())[0]).toMatchObject({ state: 'FREED', reasons: [] });
    log.mockRestore();
  });
});
