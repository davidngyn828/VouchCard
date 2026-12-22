import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { createDb, creditBalances, statements } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { createLedger } from '@vouchcard/ledger-service';
import { simulatedChain } from '@vouchcard/rail-adapters';
import { issueStatements } from '@vouchcard/statements';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { createActivities } from '../src/activities';
import { ensureSchedule, STATEMENTS_SCHEDULE_ID, TASK_QUEUE } from '../src/schedule';
import { db, USD, world } from './helpers';

/** Organizations with one charge dated January 2025. */
async function charged() {
  const w = await world();
  const past = createLedger({ db, now: () => new Date('2025-01-05T12:00:00Z') });
  await past.forcePost({ orgId: w.orgId, idempotencyKey: randomUUID(), amount: USD, settlementRef: randomUUID() });
  const issued = () => db.select().from(statements).where(eq(statements.orgId, w.orgId));
  return { ...w, issued };
}

const now = () => new Date('2025-02-02T00:00:00Z');

describe('the statements job', () => {
  test('one organization failing does not stop the others', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = await charged();
    const good = await charged();
    const impatient = createDb(TEST_APP_URL, 2, { lock_timeout: 300 });
    let result = { issued: 0, failed: 0 };
    try {
      // Something else holds the bad organization's credit line for longer than the job will wait.
      await db.transaction(async (tx) => {
        await tx.select().from(creditBalances).where(eq(creditBalances.orgId, bad.orgId)).for('update');
        result = await issueStatements(impatient.db, now());
      });
    } finally {
      await impatient.close();
    }
    expect(result.failed).toBe(1);
    expect(await bad.issued()).toEqual([]);
    expect(await good.issued()).toHaveLength(1);
    expect((await issueStatements(db, now())).failed).toBe(0);
    expect(await bad.issued()).toHaveLength(1);
    log.mockRestore();
  });

  test('a bill that cannot be issued fails the run, which retries it and then shows as failed', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = await charged();
    const impatient = createDb(TEST_APP_URL, 2, { lock_timeout: 100 });
    const env = await TestWorkflowEnvironment.createTimeSkipping();
    try {
      const worker = await Worker.create({
        connection: env.nativeConnection, taskQueue: TASK_QUEUE,
        workflowsPath: fileURLToPath(new URL('../src/workflows.ts', import.meta.url)),
        activities: createActivities({ db: impatient.db, ledger: bad.ledger, chain: simulatedChain(db), now }),
      });
      await db.transaction(async (tx) => {
        await tx.select().from(creditBalances).where(eq(creditBalances.orgId, bad.orgId)).for('update');
        const error = await worker
          .runUntil(env.client.workflow.execute('statementsWorkflow', { taskQueue: TASK_QUEUE, workflowId: randomUUID() }))
          .then(() => undefined, (e) => e);
        expect(error?.cause?.cause?.message).toContain(bad.orgId);
      });
    } finally {
      await env.teardown();
      await impatient.close();
    }
    expect(log.mock.calls.filter((call) => call[1] === bad.orgId)).toHaveLength(5);
    log.mockRestore();
  });

  test('the workflow issues statements and its schedule is created once', async () => {
    const w = await charged();
    const env = await TestWorkflowEnvironment.createLocal();
    try {
      await ensureSchedule(env.client);
      await ensureSchedule(env.client);
      const handle = env.client.schedule.getHandle(STATEMENTS_SCHEDULE_ID);
      expect((await handle.describe()).spec.intervals).toMatchObject([{ every: 24 * 60 * 60_000 }]);
      const worker = await Worker.create({
        connection: env.nativeConnection, taskQueue: TASK_QUEUE,
        workflowsPath: fileURLToPath(new URL('../src/workflows.ts', import.meta.url)),
        activities: createActivities({ db, ledger: w.ledger, chain: simulatedChain(db), now }),
      });
      await worker.runUntil(async () => {
        await handle.trigger();
        for (let i = 0; i < 300 && (await w.issued()).length === 0; i++) await new Promise((r) => setTimeout(r, 200));
      });
    } finally {
      await env.teardown();
    }
    expect((await w.issued()).map((s) => s.month)).toEqual(['2025-01']);
  });
});
