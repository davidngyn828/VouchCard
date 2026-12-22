import { createHash, randomBytes } from 'node:crypto';
import { mandates, payments, type Db } from '@vouchcard/db';
import { HoldClosedError, type Ledger } from '@vouchcard/ledger-service';
import { parsePaymentRequired, signPayment, walletAddress, type Terms } from '@vouchcard/rail-adapters';
import { HttpError, type Actor } from '@vouchcard/request-auth';
import { and, eq } from 'drizzle-orm';

export type Deps = {
  db: Db;
  ledger: Ledger;
  walletKey: `0x${string}`;
  now?: () => Date;
  sign?: typeof signPayment;
};

export type PayInput = { idempotencyKey: string; mandateId: string; paymentRequired: string };
type Agent = Extract<Actor, { kind: 'agent' }>;
type Payment = typeof payments.$inferSelect;

/** The most one payment may be, whatever a mandate allows: the seller's address is the agent's word. */
export const CEILING_MICROS = 1_000_000n;
export const MAX_LIFETIME_SECONDS = 300;

const view = ({ id, state, reasons, header }: Payment) => ({
  paymentId: id,
  state,
  reasons,
  // Only a payment still holding (or billed for) its money gives out its header.
  ...(header && (state === 'SIGNED' || state === 'PAID') ? { paymentSignature: header } : {}),
});

const reload = async (db: Db, id: string) => (await db.select().from(payments).where(eq(payments.id, id)))[0]!;

/** Moves a payment on only if nothing else has moved it since it was received. */
const fromReceived = (id: string) => and(eq(payments.id, id), eq(payments.state, 'RECEIVED'));

/** Release whatever this payment reserved, if it got that far. */
async function release({ ledger }: Deps, { id, orgId }: Payment): Promise<void> {
  const reserved = await ledger.findOperation({ orgId, idempotencyKey: `x402:${id}` });
  if (!reserved?.holdId) return;
  try {
    await ledger.releaseHold({ orgId, idempotencyKey: `x402:release:${id}`, holdId: reserved.holdId });
  } catch (error) {
    // The sweep got there first.
    if (!(error instanceof HoldClosedError)) throw error;
  }
}

/**
 * Record, then reserve, then sign. The header is saved in the step that marks the payment SIGNED and
 * handed out only from a row in that state, so there is never a header without money reserved for it.
 */
export async function pay(deps: Deps, agent: Agent, input: PayInput) {
  const terms = parsePaymentRequired(input.paymentRequired);
  if (!terms) throw new HttpError(400, 'no supported x402 payment terms');
  const requestHash = createHash('sha256').update(JSON.stringify([input.mandateId, input.paymentRequired])).digest('hex');
  const seconds = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
  const validBefore = seconds + Math.min(terms.maxTimeoutSeconds, MAX_LIFETIME_SECONDS);

  const [row] = await deps.db.insert(payments).values({
    orgId: agent.orgId,
    agentId: agent.agentId,
    mandateId: input.mandateId,
    idempotencyKey: input.idempotencyKey,
    requestHash,
    network: terms.network,
    asset: terms.asset,
    payer: walletAddress(deps.walletKey),
    payTo: terms.payTo,
    amountMicros: terms.amountMicros,
    nonce: `0x${randomBytes(32).toString('hex')}`,
    validBefore: new Date(validBefore * 1000),
    state: 'RECEIVED',
  }).onConflictDoNothing().returning();

  if (!row) {
    const [existing] = await deps.db.select().from(payments).where(and(
      eq(payments.orgId, agent.orgId),
      eq(payments.agentId, agent.agentId),
      eq(payments.idempotencyKey, input.idempotencyKey),
    ));
    if (existing!.requestHash !== requestHash) throw new HttpError(409, 'idempotency key reused for a different request');
    if (existing!.state === 'RECEIVED') throw new HttpError(409, 'still being processed');
    return view(existing!);
  }

  try {
    return await reserveAndSign(deps, agent, terms, row, seconds);
  } catch (error) {
    // Claim the row first: if the header was saved after all, the claim fails and the money stays reserved.
    // Whatever this cannot finish, the resolution job does.
    await abandon(deps, row).catch(() => {});
    throw error;
  }
}

async function abandon(deps: Deps, row: Payment): Promise<void> {
  const [claimed] = await deps.db.update(payments).set({ state: 'FREED' }).where(fromReceived(row.id)).returning();
  // Also when the job claimed it first: it may have looked before the money was reserved.
  if (claimed || (await reload(deps.db, row.id)).state === 'FREED') await release(deps, row);
}

async function reserveAndSign(deps: Deps, agent: Agent, terms: Terms, row: Payment, seconds: number) {
  const { db, ledger } = deps;
  const { id, orgId, mandateId, payTo, amountMicros } = row;
  const refuse = async (reasons: string[]) => {
    const [refused] = await db.update(payments).set({ state: 'REFUSED', reasons }).where(fromReceived(id)).returning();
    return view(refused ?? (await reload(db, id)));
  };

  if (amountMicros > CEILING_MICROS) return refuse(['OVER_CEILING']);
  const [mandate] = await db.select({ id: mandates.id }).from(mandates)
    .where(and(eq(mandates.id, mandateId), eq(mandates.orgId, orgId), eq(mandates.agentId, agent.agentId)));
  if (!mandate) return refuse(['MANDATE_NOT_FOUND']);

  const [paidBefore] = await db.select({ id: payments.id }).from(payments)
    .where(and(eq(payments.orgId, orgId), eq(payments.payTo, payTo), eq(payments.state, 'PAID'))).limit(1);

  const reserved = await ledger.reserveMicroHold({
    orgId, idempotencyKey: `x402:${id}`, mandateId, agentDid: agent.did, amount: amountMicros, currency: 'USD',
    firstTimeMerchant: !paidBefore, payee: payTo,
  });
  // Nobody can approve a payment this way, so needing approval is a refusal.
  if (reserved.status === 'ESCALATION_REQUIRED') return refuse(['NEEDS_APPROVAL', ...reserved.reasons]);
  if (reserved.status !== 'POSTED') return refuse(reserved.reasons);

  const header = await (deps.sign ?? signPayment)(deps.walletKey, terms, {
    from: row.payer,
    to: payTo,
    value: amountMicros,
    validAfter: seconds - 60,
    validBefore: row.validBefore.getTime() / 1000,
    nonce: row.nonce as `0x${string}`,
  });
  const [signed] = await db.update(payments).set({ state: 'SIGNED', header, holdId: reserved.holdId })
    .where(fromReceived(id)).returning();
  if (signed) return view(signed);
  // The job gave this payment up while we worked. The header is dropped, so the money can go back.
  await release(deps, row);
  return view(await reload(db, id));
}
