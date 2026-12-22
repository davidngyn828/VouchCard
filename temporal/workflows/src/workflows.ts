// Bundled into Temporal's sandbox: only @temporalio/workflow and types may be imported.
import { proxyActivities } from '@temporalio/workflow';
import type { Activities } from './activities';
import type { PaymentResult } from './payments';
import type { SweepResult } from './sweep';

// A job may take ten minutes, but a worker that has said nothing for thirty seconds is taken to be gone.
const limits = { startToCloseTimeout: '10 minutes', heartbeatTimeout: '30 seconds' } as const;

const { runSweep, runPayments } = proxyActivities<Activities>(limits);

// Five tries over about an hour and a half, then the run is marked failed. Issuing again is harmless.
const { runStatements } = proxyActivities<Activities>({
  ...limits,
  retry: { initialInterval: '1 minute', backoffCoefficient: 4, maximumAttempts: 5 },
});

export async function sweepWorkflow(): Promise<SweepResult> {
  return runSweep();
}

export async function paymentsWorkflow(): Promise<PaymentResult> {
  return runPayments();
}

export async function statementsWorkflow(): Promise<{ issued: number }> {
  return runStatements();
}
