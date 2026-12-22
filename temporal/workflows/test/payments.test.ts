import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { agentIdentities, holds, mandates, payments } from '@vouchcard/db';
import { pay, type Deps } from '@vouchcard/payment-service';
import { signPayment, simulatedChain, simulatedSettle, type Chain } from '@vouchcard/rail-adapters';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { createActivities } from '../src/activities';
import { resolvePayments } from '../src/payments';
import { ensureSchedule, PAYMENTS_SCHEDULE_ID, TASK_QUEUE } from '../src/schedule';
import { sweep } from '../src/sweep';
import { paymentsWorkflow } from '../src/workflows';
import { DAY, db, later, MINUTE, world } from './helpers';

const walletKey = `0x${randomBytes(32).toString('hex')}` as const;
const chain = simulatedChain(db);
const AMOUNT = 4000n;

async function paying() {
  const w = await world();
  const [agent] = await db.select().from(agentIdentities).where(eq(agentIdentities.orgId, w.orgId));
  const [mandate] = await db.select().from(mandates).where(eq(mandates.orgId, w.orgId));
  const actor = { kind: 'agent' as const, orgId: w.orgId, agentId: agent!.id, did: agent!.did };
  const payTo = `0x${randomBytes(20).toString('hex')}`;
  const paymentRequired = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepts: [{
      scheme: 'exact', network: 'eip155:84532', amount: AMOUNT.toString(), payTo,
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', maxTimeoutSeconds: 120,
    }],
  })).toString('base64');

  const create = async (deps: Partial<Deps> = {}) => {
    const input = { idempotencyKey: randomUUID(), mandateId: mandate!.id, paymentRequired };
    const result = await pay({ db, ledger: w.ledger, walletKey, ...deps }, actor, input);
    return { ...result, id: result.paymentId };
  };
  const row = async (id: string) => (await db.select().from(payments).where(eq(payments.id, id)))[0]!;
  const settle = (header: string, at = new Date()) => simulatedSettle(db, header, { payTo, amountMicros: AMOUNT }, at);
  const balances = async () => {
    const b = await w.ledger.getBalances(w.orgId);
    expect(b).toEqual(await w.ledger.entryTotals(w.orgId));
    return { held: b.held, owed: b.receivable };
  };
  return { ...w, create, row, settle, balances };
}

type World = Awaited<ReturnType<typeof paying>>;
const run = (w: World, ms = 0, over: Chain = chain) => resolvePayments({ db, ledger: w.ledger, chain: over, now: later(ms) });
const down: Chain = { isUsed: async () => { throw new Error('rpc down'); } };

describe('resolving x402 payments', () => {
  test('a used payment is billed once, even run twice or concurrently', async () => {
    const w = await paying();
    const p = await w.create();
    expect(await w.settle(p.paymentSignature!)).toBe(true);
    await Promise.all([run(w), run(w)]);
    await run(w, 10 * MINUTE);
    expect((await w.row(p.id)).state).toBe('PAID');
    expect(await w.balances()).toEqual({ held: 0n, owed: AMOUNT });
  });

  test('an unused one is freed only after expiry plus a minute', async () => {
    const w = await paying();
    const p = await w.create();
    const expiresIn = (await w.row(p.id)).validBefore.getTime() - Date.now();
    await run(w);
    await run(w, expiresIn + 55_000);
    expect((await w.row(p.id)).state).toBe('SIGNED');
    expect(await w.balances()).toEqual({ held: AMOUNT, owed: 0n });
    await run(w, expiresIn + 65_000);
    expect((await w.row(p.id)).state).toBe('FREED');
    expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
  });

  test('one settled in the last second is billed, not freed', async () => {
    const w = await paying();
    const p = await w.create();
    const { validBefore } = await w.row(p.id);
    expect(await w.settle(p.paymentSignature!, new Date(validBefore.getTime() - 1000))).toBe(true);
    await run(w, 10 * MINUTE);
    expect((await w.row(p.id)).state).toBe('PAID');
    expect(await w.balances()).toEqual({ held: 0n, owed: AMOUNT });
  });

  test('an unreachable chain frees nothing, and one failure does not stop the rest', async () => {
    const w = await paying();
    const bad = await w.create();
    const good = await w.create();
    await run(w, 10 * MINUTE, down);
    expect((await w.row(bad.id)).state).toBe('SIGNED');
    const { nonce } = await w.row(bad.id);
    const result = await run(w, 10 * MINUTE, { isUsed: (q) => (q.nonce === nonce ? down.isUsed(q) : chain.isUsed(q)) });
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect((await w.row(bad.id)).state).toBe('SIGNED');
    expect((await w.row(good.id)).state).toBe('FREED');
    expect(await w.balances()).toEqual({ held: AMOUNT, owed: 0n });
  });

  test('a crash after the capture still bills once', async () => {
    const w = await paying();
    const p = await w.create();
    await w.settle(p.paymentSignature!);
    const crashing = {
      ...w.ledger,
      captureHold: async (op: Parameters<typeof w.ledger.captureHold>[0]) => {
        await w.ledger.captureHold(op);
        throw new Error('crash');
      },
    };
    await resolvePayments({ db, ledger: crashing, chain });
    expect((await w.row(p.id)).state).toBe('SIGNED');
    await run(w);
    expect((await w.row(p.id)).state).toBe('PAID');
    expect(await w.balances()).toEqual({ held: 0n, owed: AMOUNT });
  });

  test('a stale RECEIVED payment is freed, and its late request gets no signature', async () => {
    const w = await paying();
    let midway: unknown;
    // The job runs while the request is between reserving and saving, as if the request had hung.
    const late = await w.create({
      sign: async (...args) => {
        await run(w, 1 * MINUTE);
        midway = await w.balances();
        await run(w, 6 * MINUTE);
        return signPayment(...args);
      },
    });
    expect(midway).toEqual({ held: AMOUNT, owed: 0n });
    expect(late).toMatchObject({ state: 'FREED' });
    expect(late.paymentSignature).toBeUndefined();
    expect((await w.row(late.id)).header).toBeNull();
    expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
  });

  test('a stale RECEIVED payment whose request died has its hold released', async () => {
    const w = await paying();
    let id = '';
    await expect(w.create({ ledger: {
      ...w.ledger,
      reserveMicroHold: async (op) => {
        id = op.idempotencyKey.slice('x402:'.length);
        const result = await w.ledger.reserveMicroHold(op);
        await run(w, 6 * MINUTE);
        expect((await w.row(id)).state).toBe('FREED');
        expect(await w.balances()).toEqual({ held: 0n, owed: 0n });
        throw new Error('died');
      },
    } })).rejects.toThrow('died');
  });

  test('the seven-day sweep leaves an open payment hold alone and frees a freed one', async () => {
    const w = await paying();
    const open = await w.create();
    const freed = await w.create();
    // As if the job had marked it freed and died before releasing.
    await db.update(payments).set({ state: 'FREED' }).where(eq(payments.id, freed.id));
    await sweep({ db, ledger: w.ledger, now: later(8 * DAY) });
    const status = async (id: string) => (await db.select().from(holds).where(eq(holds.id, (await w.row(id)).holdId!)))[0]!.status;
    expect(await status(open.id)).toBe('OPEN');
    expect(await status(freed.id)).toBe('CLOSED');
    expect(await w.balances()).toEqual({ held: AMOUNT, owed: 0n });
  });

  test('the job never reads a stored header', async () => {
    const w = await paying();
    await w.create();
    const selections: unknown[] = [];
    const watched = new Proxy(db, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property !== 'select') return typeof value === 'function' ? value.bind(target) : value;
        return (fields?: Record<string, unknown>) => {
          selections.push(fields && Object.keys(fields));
          return target.select(fields as never);
        };
      },
    }) as typeof db;
    await resolvePayments({ db: watched, ledger: w.ledger, chain });
    expect(selections).toEqual([expect.not.arrayContaining(['header'])]);
  });

  test('the payments workflow runs and its schedule is created once', async () => {
    const w = await paying();
    const p = await w.create();
    await w.settle(p.paymentSignature!);
    const env = await TestWorkflowEnvironment.createLocal();
    try {
      await ensureSchedule(env.client);
      await ensureSchedule(env.client);
      const handle = env.client.schedule.getHandle(PAYMENTS_SCHEDULE_ID);
      expect((await handle.describe()).spec.intervals).toMatchObject([{ every: 60_000 }]);
      const worker = await Worker.create({
        connection: env.nativeConnection, taskQueue: TASK_QUEUE,
        workflowsPath: fileURLToPath(new URL('../src/workflows.ts', import.meta.url)),
        activities: createActivities({ db, ledger: w.ledger, chain }),
      });
      await worker.runUntil(async () => {
        await handle.trigger();
        for (let i = 0; i < 300 && (await w.row(p.id)).state === 'SIGNED'; i++) await new Promise((r) => setTimeout(r, 200));
      });
      expect(paymentsWorkflow.name).toBe('paymentsWorkflow');
    } finally {
      await env.teardown();
    }
    expect((await w.row(p.id)).state).toBe('PAID');
  });
});
