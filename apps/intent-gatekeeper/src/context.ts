import type { Db, Recorder } from '@vouchcard/db';
import type { Ledger } from '@vouchcard/ledger-service';
import type { UnlockStore } from '@vouchcard/unlock-store';
import type { Verifier } from './verifier';

export type Deps = {
  db: Db;
  ledger: Ledger;
  store: UnlockStore;
  verifier: Verifier;
  now?: () => Date;
  verifierTimeoutMs?: number;
  timings?: Recorder;
};

export const clock = (deps: Deps): Date => deps.now?.() ?? new Date();

export { HttpError } from '@vouchcard/request-auth';
