import { cardTransactions, intentClearances, mandates } from '@vouchcard/db';
import { hashRequest, parseMicros, type SignedMandate } from '@vouchcard/mandate-dsl';
import { normalizeMerchant } from '@vouchcard/unlock-store';
import { and, eq } from 'drizzle-orm';
import type { Actor } from '@vouchcard/request-auth';
import { clock, HttpError, type Deps } from './context';
import { issue, setStatus } from './issue';
import { maxCharge, type ClearRequest } from './schema';
import { runVerifier } from './verifier';
import { view, type ClearanceRow, type ClearanceView } from './view';

const PENDING_TTL_MS = 600_000;
type Agent = Extract<Actor, { kind: 'agent' }>;

const withoutReason = ({ reason: _, ...rest }: ClearRequest): string => hashRequest(rest);

export async function clear(deps: Deps, agent: Agent, request: ClearRequest): Promise<ClearanceView> {
  const started = performance.now();
  const requestHash = hashRequest(request);
  const total = parseMicros(request.total);
  const merchant = normalizeMerchant(request.merchant.name);

  const [used] = await deps.db.select({ id: intentClearances.id }).from(intentClearances)
    .innerJoin(cardTransactions, eq(cardTransactions.clearanceId, intentClearances.id))
    .where(and(
      eq(intentClearances.orgId, agent.orgId),
      eq(intentClearances.merchantNameNormalized, merchant),
      eq(cardTransactions.state, 'AUTHORIZED'),
    ))
    .limit(1);

  // Claim the idempotency key before doing anything slow or paid.
  const [created] = await deps.db.insert(intentClearances).values({
    orgId: agent.orgId, agentId: agent.agentId, mandateId: request.mandateId,
    idempotencyKey: request.idempotencyKey, requestHash, request, merchantNameNormalized: merchant,
    requestedMicros: total, maxMicros: maxCharge(total), mcc: request.mcc, currency: request.currency,
    firstTimeMerchant: !used, status: 'PROCESSING', traceId: request.traceId,
  }).onConflictDoNothing().returning();

  if (!created) {
    const [existing] = await deps.db.select().from(intentClearances).where(and(
      eq(intentClearances.orgId, agent.orgId),
      eq(intentClearances.agentId, agent.agentId),
      eq(intentClearances.idempotencyKey, request.idempotencyKey),
    ));
    // Agents reword: a retry differing only in its reason is the same request, and the first reason stands.
    if (withoutReason(existing!.request as ClearRequest) !== withoutReason(request)) throw new HttpError(422, 'idempotency key reused for a different request');
    if (existing!.status === 'PROCESSING') throw new HttpError(409, 'still being processed');
    return view(deps, existing!, true);
  }

  try {
    const answer = await view(deps, await decideNew(deps, agent, created, request), true);
    const ms = Math.round(performance.now() - started);
    deps.timings?.(async () => ({
      orgId: agent.orgId, kind: 'CLEARANCE', ref: created.id, clearanceId: created.id, outcome: 'ANSWERED', ms,
    }));
    return answer;
  } catch (error) {
    await setStatus(deps, created.id, { status: 'DENIED', reasons: ['INTERNAL_ERROR'] }).catch(() => {});
    throw error;
  }
}

async function decideNew(deps: Deps, agent: Agent, row: ClearanceRow, request: ClearRequest): Promise<ClearanceRow> {
  const deny = (reasons: string[], verdict?: object) => setStatus(deps, row.id, { status: 'DENIED', reasons, verdict });

  const [mandate] = await deps.db.select().from(mandates).where(and(
    eq(mandates.id, request.mandateId), eq(mandates.orgId, agent.orgId), eq(mandates.agentId, agent.agentId),
  ));
  if (!mandate) return deny(['MANDATE_NOT_FOUND']);

  const preview = await deps.ledger.previewSpend({
    orgId: agent.orgId, mandateId: mandate.id, agentDid: agent.did, amount: row.maxMicros,
    currency: request.currency, mcc: request.mcc, firstTimeMerchant: row.firstTimeMerchant,
  });
  if (preview.decision === 'DENY') return deny(preview.reasons);

  const verdict = await runVerifier(deps.verifier, {
    objective: (mandate.document as SignedMandate).mandate.semantic_objective,
    merchant: request.merchant,
    cart: request.lines,
    tax: request.tax,
    shipping: request.shipping,
    total: request.total,
  }, deps.verifierTimeoutMs);
  if (verdict.verdict === 'MISMATCH') {
    return deny([verdict.flags.includes('VERIFIER_FAILED') ? 'VERIFIER_FAILED' : 'CART_MISMATCH'], verdict);
  }

  const reasons = [...preview.reasons, ...(verdict.verdict === 'UNSURE' ? ['CART_UNSURE'] : [])];
  if (reasons.length > 0) {
    return setStatus(deps, row.id, {
      status: 'PENDING_APPROVAL', reasons, verdict,
      expiresAt: new Date(clock(deps).getTime() + PENDING_TTL_MS),
    });
  }
  return issue(deps, await setStatus(deps, row.id, { verdict }), agent.did);
}
