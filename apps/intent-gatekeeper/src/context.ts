import type { Db } from '@vouchcard/db';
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
};

export const clock = (deps: Deps): Date => deps.now?.() ?? new Date();

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}
