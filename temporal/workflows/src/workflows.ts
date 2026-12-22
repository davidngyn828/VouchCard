// Bundled into Temporal's sandbox: only @temporalio/workflow and types may be imported.
import { proxyActivities } from '@temporalio/workflow';
import type { Activities } from './activities';
import type { PaymentResult } from './payments';
import type { SweepResult } from './sweep';

const { runSweep, runPayments } = proxyActivities<Activities>({ startToCloseTimeout: '10 minutes' });

// Five tries over about an hour and a half, then the run is marked failed. Issuing again is harmless.
const { runStatements } = proxyActivities<Activities>({
  startToCloseTimeout: '10 minutes',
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
