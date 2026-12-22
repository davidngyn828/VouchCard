// Bundled into Temporal's sandbox: only @temporalio/workflow and types may be imported.
import { proxyActivities } from '@temporalio/workflow';
import type { Activities } from './activities';
import type { SweepResult } from './sweep';

const { runSweep } = proxyActivities<Activities>({ startToCloseTimeout: '10 minutes' });

export async function sweepWorkflow(): Promise<SweepResult> {
  return runSweep();
}
