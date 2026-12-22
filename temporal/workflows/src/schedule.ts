import { ScheduleAlreadyRunning, ScheduleOverlapPolicy, type Client } from '@temporalio/client';

export const TASK_QUEUE = 'vouch-sweep';
export const SCHEDULE_ID = 'vouch-sweep';
export const PAYMENTS_SCHEDULE_ID = 'vouch-payments';
export const STATEMENTS_SCHEDULE_ID = 'vouch-statements';

const SCHEDULES = [
  { scheduleId: SCHEDULE_ID, every: '15 minutes', workflowType: 'sweepWorkflow' },
  { scheduleId: PAYMENTS_SCHEDULE_ID, every: '1 minute', workflowType: 'paymentsWorkflow' },
  { scheduleId: STATEMENTS_SCHEDULE_ID, every: '1 day', workflowType: 'statementsWorkflow' },
] as const;

/** Create whichever schedules are not there yet. */
export async function ensureSchedule(client: Client): Promise<void> {
  for (const { scheduleId, every, workflowType } of SCHEDULES) {
    try {
      await client.schedule.create({
        scheduleId,
        spec: { intervals: [{ every }] },
        action: { type: 'startWorkflow', workflowType, taskQueue: TASK_QUEUE },
        policies: { overlap: ScheduleOverlapPolicy.SKIP },
      });
    } catch (error) {
      if (!(error instanceof ScheduleAlreadyRunning)) throw error;
    }
  }
}
