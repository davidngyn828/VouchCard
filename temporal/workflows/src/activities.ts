import { issueStatements } from '@vouchcard/statements';
import { resolvePayments, type PaymentDeps, type PaymentResult } from './payments';
import { sweep, type SweepResult } from './sweep';

export const createActivities = (deps: PaymentDeps) => ({
  runSweep: (): Promise<SweepResult> => sweep(deps),
  runPayments: (): Promise<PaymentResult> => resolvePayments(deps),
  /** Fails when any bill could not be issued, so that Temporal retries it and shows it. */
  runStatements: async () => {
    const result = await issueStatements(deps.db, deps.now?.() ?? new Date());
    if (result.failed > 0) {
      const named = result.failedOrgs.slice(0, 10).join(', ');
      throw new Error(`statements not issued for ${result.failed} organization(s), ${result.issued} issued: ${named}`);
    }
    return { issued: result.issued };
  },
});
export type Activities = ReturnType<typeof createActivities>;
