import { createHash, randomUUID } from 'node:crypto';
import { creditBalances, ledgerAccounts, ledgerEntries, ledgerTransactions } from '@vouchcard/db';
import { MAX_MICROS } from '@vouchcard/mandate-dsl';
import canonicalize from 'canonicalize';
import { and, eq } from 'drizzle-orm';
import { ExternalRefConflictError, IdempotencyConflictError, InvalidRequestError, NotFoundError } from './errors';
import type { AccountType, BalanceRow, Balances, Ctx, Micros, OpBase, OpResult, Outcome, Tx } from './types';

export function assertAmount(amount: Micros, min: Micros = 1n): void {
  if (typeof amount !== 'bigint' || amount < min || amount > MAX_MICROS) {
    throw new InvalidRequestError(`amount out of range: ${amount}`);
  }
}

export const toBalances = (row: BalanceRow): Balances => ({
  limit: row.limitMicros,
  available: row.availableMicros,
  held: row.heldMicros,
  receivable: row.receivableMicros,
});

/** Every writer takes this lock first, which serializes all writes for one organization. */
export async function lockCreditLine(tx: Tx, orgId: string): Promise<BalanceRow> {
  const [row] = await tx.select().from(creditBalances).where(eq(creditBalances.orgId, orgId)).for('update');
  if (!row) throw new NotFoundError('no credit line: call setCreditLimit first');
  return row;
}

const BALANCE_FIELD = {
  CREDIT_LINE_LIMIT: 'limit',
  AVAILABLE_CREDIT: 'available',
  PENDING_AUTH_HOLDS: 'held',
  SETTLED_RECEIVABLES: 'receivable',
} as const satisfies Record<AccountType, keyof Balances>;

/** Signed effect of an entry: the limit is debit-normal, the other buckets credit-normal. */
export function effect(account: AccountType, direction: 'DEBIT' | 'CREDIT', amount: Micros) {
  const debitNormal = account === 'CREDIT_LINE_LIMIT';
  return { field: BALANCE_FIELD[account], delta: (direction === 'DEBIT') === debitNormal ? amount : -amount };
}

const sha256 = (value: object) =>
  createHash('sha256')
    .update(canonicalize(JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v))))!)
    .digest('hex');

type StoredTx = typeof ledgerTransactions.$inferSelect;

export const toResult = (row: StoredTx): OpResult => ({
  status: row.status,
  transactionId: row.id,
  ...(row.holdId ? { holdId: row.holdId } : {}),
  reasons: row.reasons,
  flags: row.flags,
});

export async function runOperation(
  ctx: Ctx,
  req: { op: OpBase; type: string; hashInput: object; externalRef?: string },
  body: (tx: Tx, balances: Balances, now: Date) => Promise<Outcome>,
): Promise<OpResult> {
  const { op, type, externalRef } = req;
  if (!op.idempotencyKey) throw new InvalidRequestError('idempotency key required');
  if (externalRef === '') throw new InvalidRequestError('external reference required');
  const requestHash = sha256({ type, ...req.hashInput });

  return ctx.db.transaction(
    async (tx) => {
      const balances = toBalances(await lockCreditLine(tx, op.orgId));
      const ofOrg = eq(ledgerTransactions.orgId, op.orgId);

      const [sameKey] = await tx.select().from(ledgerTransactions)
        .where(and(ofOrg, eq(ledgerTransactions.idempotencyKey, op.idempotencyKey)));
      if (sameKey) {
        if (sameKey.requestHash !== requestHash) throw new IdempotencyConflictError(op.idempotencyKey);
        return toResult(sameKey);
      }
      if (externalRef !== undefined) {
        const [sameRef] = await tx.select().from(ledgerTransactions)
          .where(and(ofOrg, eq(ledgerTransactions.type, type), eq(ledgerTransactions.externalRef, externalRef)));
        if (sameRef) {
          if (sameRef.requestHash !== requestHash) throw new ExternalRefConflictError(externalRef);
          return toResult(sameRef);
        }
      }

      // One reading, so the limit check and the stored date agree across midnight.
      const now = ctx.now();
      const outcome = await body(tx, balances, now);
      if (outcome.kind === 'escalate') {
        return { status: 'ESCALATION_REQUIRED', reasons: outcome.reasons, flags: [] };
      }

      const id = randomUUID();
      const { status, reasons, flags, holdId } = outcome;
      await tx.insert(ledgerTransactions).values({
        id,
        orgId: op.orgId,
        idempotencyKey: op.idempotencyKey,
        requestHash,
        type,
        status,
        amountMicros: outcome.amount,
        mandateId: outcome.mandateId,
        holdId,
        externalRef,
        cardRef: outcome.cardRef,
        approvalRef: outcome.approvalRef,
        reasons,
        flags,
        spendAt: now,
      });

      const moves = outcome.moves.filter((m) => m.amount !== 0n);
      if (moves.length > 0) {
        const accounts = await tx.select().from(ledgerAccounts).where(eq(ledgerAccounts.orgId, op.orgId));
        const accountId = new Map(accounts.map((a) => [a.accountType, a.id]));
        const next = { ...balances };
        const entries = moves.flatMap((move) =>
          (['DEBIT', 'CREDIT'] as const).map((direction) => {
            const account = direction === 'DEBIT' ? move.debit : move.credit;
            const { field, delta } = effect(account, direction, move.amount);
            next[field] += delta;
            return { ledgerTxId: id, accountId: accountId.get(account)!, direction, amountMicros: move.amount };
          }),
        );
        await tx.insert(ledgerEntries).values(entries);
        await tx.update(creditBalances).set({
          limitMicros: next.limit,
          availableMicros: next.available,
          heldMicros: next.held,
          receivableMicros: next.receivable,
        }).where(eq(creditBalances.orgId, op.orgId));
      }

      return { status, transactionId: id, ...(holdId ? { holdId } : {}), reasons, flags };
    },
    { isolationLevel: 'read committed' },
  );
}
