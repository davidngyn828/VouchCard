import { resolvePayments, type PaymentDeps, type PaymentResult } from './payments';
import { sweep, type SweepResult } from './sweep';

export const createActivities = (deps: PaymentDeps) => ({
  runSweep: (): Promise<SweepResult> => sweep(deps),
  runPayments: (): Promise<PaymentResult> => resolvePayments(deps),
});
export type Activities = ReturnType<typeof createActivities>;
