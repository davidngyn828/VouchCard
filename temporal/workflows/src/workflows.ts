// Bundled into Temporal's sandbox: only @temporalio/workflow and types may be imported.
import { proxyActivities } from '@temporalio/workflow';
import type { Activities } from './activities';
import type { PaymentResult } from './payments';
import type { SweepResult } from './sweep';

const { runSweep, runPayments, runStatements } = proxyActivities<Activities>({ startToCloseTimeout: '10 minutes' });

export async function sweepWorkflow(): Promise<SweepResult> {
  return runSweep();
}

export async function paymentsWorkflow(): Promise<PaymentResult> {
  return runPayments();
}

export async function statementsWorkflow(): Promise<{ issued: number; failed: number }> {
  return runStatements();
}
