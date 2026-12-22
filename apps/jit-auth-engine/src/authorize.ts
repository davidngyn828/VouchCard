import { authorizationRefusals, cardTransactions, virtualCards, type Db, type Recorder } from '@vouchcard/db';
import { HoldClosedError, type Ledger } from '@vouchcard/ledger-service';
import { hashRequest } from '@vouchcard/mandate-dsl';
import { simulatedIssuer, type Authorization } from '@vouchcard/rail-adapters';
import { merchantMatches, type Unlock, type UnlockStore, safeError } from '@vouchcard/unlock-store';
import { and, eq, inArray } from 'drizzle-orm';

const PROVIDER = simulatedIssuer.provider;

export type Deps = { db: Db; ledger: Ledger; store: UnlockStore; secret: string; now?: () => Date; deadlineMs?: number; timings?: Recorder };
export type Answer = { result: 'APPROVED' | 'DECLINED'; reasons: string[] };

export const declined = (...reasons: string[]): Answer => ({ result: 'DECLINED', reasons });
const APPROVED: Answer = { result: 'APPROVED', reasons: [] };

type TxRow = typeof cardTransactions.$inferSelect;
type State = TxRow['state'];

const holdKey = (txId: string) => `auth:${PROVIDER}:${txId}`;
const releaseKey = (txId: string) => `release:${PROVIDER}:${txId}`;
const thisTx = (txId: string) => and(eq(cardTransactions.issuerProvider, PROVIDER), eq(cardTransactions.issuerTxId, txId));

/** For work whose failure must not change the answer. */
async function quietly(what: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(`${what} failed:`, safeError(error));
  }
}

async function findTx(deps: Deps, txId: string): Promise<TxRow | undefined> {
  const [row] = await deps.db.select().from(cardTransactions).where(thisTx(txId));
  return row;
}

/** Move to DECLINED only from the given states. False if the row had already moved on. */
async function markDeclined(deps: Deps, txId: string, from: State[], reasons: string[]): Promise<boolean> {
  const rows = await deps.db.update(cardTransactions).set({ state: 'DECLINED', reasons })
    .where(and(thisTx(txId), inArray(cardTransactions.state, from)))
    .returning({ id: cardTransactions.id });
  return rows.length > 0;
}

/** Release any hold this transaction made and free the unlock. Safe to repeat. */
async function releaseHold(deps: Deps, orgId: string, txId: string, token: string): Promise<void> {
  const hold = await deps.ledger.findOperation({ orgId, idempotencyKey: holdKey(txId) });
  if (hold?.holdId) {
    try {
      await deps.ledger.releaseHold({ orgId, idempotencyKey: releaseKey(txId), holdId: hold.holdId });
    } catch (error) {
      // Settlement or the sweep closed it first: there is nothing left to release.
      if (!(error instanceof HoldClosedError)) throw error;
    }
  }
  await quietly('freeing the unlock', () => deps.store.release(token, txId));
}

/** Why a charge on a known card was refused, for whoever asks what became of the clearance. */
async function recordRefusal(deps: Deps, payload: Authorization, reasons: string[]): Promise<void> {
  const [card] = await deps.db.select().from(virtualCards).where(eq(virtualCards.token, payload.cardToken));
  if (!card) return;
  await deps.db.insert(authorizationRefusals).values({
    orgId: card.orgId, cardId: card.id, clearanceId: card.clearanceId, issuerProvider: PROVIDER,
    issuerTxId: payload.transactionId, reasons, amountMicros: payload.amountMicros,
  }).onConflictDoNothing();
}

/** A transaction seen before. It never approves anything that was not already approved. */
async function resolveExisting(deps: Deps, row: TxRow, fingerprint: string, token: string): Promise<Answer> {
  // Settlement got here before the authorization did.
  if (row.fingerprint === 'closed') return declined(...row.reasons);
  if (row.fingerprint !== fingerprint) return declined('TRANSACTION_CHANGED');
  let current = row;
  if (current.state === 'PENDING') {
    // A crash or a duplicate in flight. Whoever loses this update releases its own hold.
    await markDeclined(deps, row.issuerTxId, ['PENDING'], ['INTERRUPTED']);
    current = (await findTx(deps, row.issuerTxId))!;
  }
  if (current.state === 'AUTHORIZED') return APPROVED;
  await releaseHold(deps, current.orgId, current.issuerTxId, token);
  return declined(...current.reasons);
}

/** Undo this request's own work. False if it could not finish; a retry completes it. */
async function compensate(deps: Deps, orgId: string, txId: string, token: string, reason: string): Promise<boolean> {
  try {
    await markDeclined(deps, txId, ['PENDING', 'AUTHORIZED'], [reason]);
    await releaseHold(deps, orgId, txId, token);
    return true;
  } catch (error) {
    console.error('compensation failed:', safeError(error));
    return false;
  }
}

/** `commit` stops the clock; it fails if the decline has already been sent. */
type Deadline = { passed: () => boolean; commit: () => boolean };

export async function authorize(deps: Deps, payload: Authorization): Promise<Answer> {
  let passed = false;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Answer>((resolve) => {
    timer = setTimeout(() => {
      passed = true;
      resolve(declined('TIMEOUT'));
    }, deps.deadlineMs ?? 1000);
  });
  const deadline: Deadline = {
    passed: () => passed,
    commit: () => {
      if (!passed) clearTimeout(timer);
      return !passed;
    },
  };
  try {
    return await Promise.race([decide(deps, payload, deadline), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function decide(deps: Deps, payload: Authorization, deadline: Deadline): Promise<Answer> {
  const txId = payload.transactionId;
  const token = payload.cardToken;
  const fingerprint = hashRequest(payload.raw);
  const amount = payload.amountMicros;

  const remember = (answer: Answer) =>
    quietly('caching the decision', () => deps.store.putDecision(txId, { fingerprint, ...answer }));
  const refuse = async (...reasons: string[]) => {
    const answer = declined(...reasons);
    await remember(answer);
    return answer;
  };

  // Refusals before the transaction has a row. Never awaited: a slow write must not turn the reason into TIMEOUT.
  const record = (...reasons: string[]) => void quietly('recording the refusal', () => recordRefusal(deps, payload, reasons));
  const turnDown = (reason: string) => {
    record(reason);
    return refuse(reason);
  };
  const outOfTime = () => {
    record('TIMEOUT');
    return declined('TIMEOUT');
  };

  let cached;
  try {
    cached = await deps.store.getDecision(txId);
  } catch {
    // The database below is the durable record.
  }
  if (cached) {
    return cached.fingerprint === fingerprint
      ? { result: cached.result, reasons: cached.reasons }
      : declined('TRANSACTION_CHANGED');
  }
  const seen = await findTx(deps, txId);
  if (seen) return resolveExisting(deps, seen, fingerprint, token);

  const unlock: Unlock | undefined = await deps.store.get(token);
  if (!unlock) return turnDown('NO_UNLOCK');
  if (amount > BigInt(unlock.maxMicros)) return turnDown('OVER_MAXIMUM');
  if (!merchantMatches(unlock.merchant, payload.descriptor)) return turnDown('MERCHANT_MISMATCH');
  // Settlement closes a card when a capture or reversal gets here first.
  const cardOpen = async () => {
    const [card] = await deps.db.select({ status: virtualCards.status }).from(virtualCards)
      .where(eq(virtualCards.id, unlock.cardId));
    return card?.status === 'ACTIVE';
  };
  if (!(await cardOpen())) return turnDown('CARD_CLOSED');
  if (deadline.passed()) return outOfTime();
  if (!(await deps.store.claim(token, txId))) return turnDown('UNLOCK_CLAIMED');

  // The durable marker comes before the hold, so no hold can exist without a record of it.
  const [created] = await deps.db.insert(cardTransactions).values({
    orgId: unlock.orgId, cardId: unlock.cardId, clearanceId: unlock.clearanceId, issuerProvider: PROVIDER,
    issuerTxId: txId, state: 'PENDING', fingerprint, mcc: payload.mcc,
    merchantDescriptor: payload.descriptor, amountMicros: amount, payload: payload.raw,
  }).onConflictDoNothing().returning();
  if (!created) return resolveExisting(deps, (await findTx(deps, txId))!, fingerprint, token);

  // From here this request owns the row, so it undoes its own work on any failure.
  const undo = async (reason: string) => {
    if (await compensate(deps, unlock.orgId, txId, token, reason)) return refuse(reason);
    return declined(reason); // not cached: a retry must reach the database and finish the release
  };

  try {
    if (deadline.passed()) return await undo('TIMEOUT');
    // Again, now that the row exists: settlement either closed the card before this read,
    // or will find the row and decline it.
    if (!(await cardOpen())) return await undo('CARD_CLOSED');

    const hold = await deps.ledger.reserveHold({
      orgId: unlock.orgId, idempotencyKey: holdKey(txId), mandateId: unlock.mandateId, agentDid: unlock.agentDid,
      amount, currency: payload.currency, mcc: payload.mcc, firstTimeMerchant: unlock.firstTimeMerchant,
      approvalRef: unlock.approvalRef, clearanceId: unlock.clearanceId,
    });
    if (hold.status !== 'POSTED') {
      const reasons = hold.status === 'ESCALATION_REQUIRED' ? ['ESCALATION_REQUIRED'] : hold.reasons;
      await markDeclined(deps, txId, ['PENDING'], reasons);
      await quietly('freeing the unlock', () => deps.store.release(token, txId));
      return refuse(...reasons);
    }
    if (deadline.passed()) return await undo('TIMEOUT');

    const won = await deps.db.update(cardTransactions).set({ state: 'AUTHORIZED', holdId: hold.holdId })
      .where(and(thisTx(txId), eq(cardTransactions.state, 'PENDING')))
      .returning({ id: cardTransactions.id });
    if (won.length === 0) return await undo('INTERRUPTED');
    if (!deadline.commit()) return await undo('TIMEOUT');
  } catch (error) {
    console.error('authorization failed:', safeError(error));
    return undo('INTERNAL_ERROR');
  }

  await quietly('marking the card used', () =>
    deps.db.update(virtualCards).set({ status: 'USED' }).where(eq(virtualCards.id, unlock.cardId)));
  await remember(APPROVED);
  return APPROVED;
}
