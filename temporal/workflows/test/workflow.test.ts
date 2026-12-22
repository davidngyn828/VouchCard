import { simulatedChain } from '@vouchcard/rail-adapters';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { describe, expect, test } from 'vitest';
import { createActivities } from '../src/activities';
import { ensureSchedule, SCHEDULE_ID, TASK_QUEUE } from '../src/schedule';
import { sweepWorkflow } from '../src/workflows';
import { DAY, db, later, world } from './helpers';

const workflowsPath = fileURLToPath(new URL('../src/workflows.ts', import.meta.url));

describe('the sweep in Temporal', () => {
  test('expires an old hold, retrying an activity that fails once', async () => {
    const w = await world();
    const id = await w.hold();
    const activities = createActivities({ db, ledger: w.ledger, chain: simulatedChain(db), now: later(8 * DAY) });
    let attempts = 0;
    const env = await TestWorkflowEnvironment.createTimeSkipping();
    try {
      const worker = await Worker.create({
        connection: env.nativeConnection, taskQueue: TASK_QUEUE, workflowsPath,
        activities: { runSweep: async () => (++attempts === 1 ? Promise.reject(new Error('once')) : activities.runSweep()) },
      });
      await worker.runUntil(env.client.workflow.execute(sweepWorkflow, { workflowId: randomUUID(), taskQueue: TASK_QUEUE }));
    } finally {
      await env.teardown();
    }
    expect(attempts).toBe(2);
    expect(await w.holdStatus(id)).toBe('CLOSED');
  });

  test('the schedule is created once, runs every 15 minutes and starts the sweep', async () => {
    const w = await world();
    const id = await w.hold();
    const env = await TestWorkflowEnvironment.createLocal();
    try {
      await ensureSchedule(env.client);
      await ensureSchedule(env.client);
      const handle = env.client.schedule.getHandle(SCHEDULE_ID);
      expect((await handle.describe()).spec.intervals).toMatchObject([{ every: 15 * 60_000 }]);
      const worker = await Worker.create({
        connection: env.nativeConnection, taskQueue: TASK_QUEUE, workflowsPath,
        activities: createActivities({ db, ledger: w.ledger, chain: simulatedChain(db), now: later(8 * DAY) }),
      });
      await worker.runUntil(async () => {
        await handle.trigger();
        for (let i = 0; i < 300 && (await w.holdStatus(id)) === 'OPEN'; i++) await new Promise((r) => setTimeout(r, 200));
      });
    } finally {
      await env.teardown();
    }
    expect(await w.holdStatus(id)).toBe('CLOSED');
  });
});
