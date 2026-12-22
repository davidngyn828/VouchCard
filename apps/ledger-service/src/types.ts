import type { creditBalances, ledgerAccounts } from '@vouchcard/db';
import type { Db } from '@vouchcard/db';
import type { Micros } from '@vouchcard/mandate-dsl';

export type { Micros };
export type OpBase = { orgId: string; idempotencyKey: string };
export type OpResult = {
  status: 'POSTED' | 'REJECTED' | 'ESCALATION_REQUIRED';
  transactionId?: string;
  holdId?: string;
  reasons: string[];
  flags: string[];
};
export type Balances = { limit: Micros; available: Micros; held: Micros; receivable: Micros };
export type AccountType = (typeof ledgerAccounts.$inferSelect)['accountType'];
export type BalanceRow = typeof creditBalances.$inferSelect;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Ctx = { db: Db; now: () => Date };
export type Move = { debit: AccountType; credit: AccountType; amount: Micros };
export type Outcome =
  | { kind: 'escalate'; reasons: string[] }
  | {
      kind: 'record';
      status: 'POSTED' | 'REJECTED';
      amount: Micros;
      moves: Move[];
      reasons: string[];
      flags: string[];
      mandateId?: string;
      holdId?: string;
      cardRef?: string;
      approvalRef?: string;
    };
