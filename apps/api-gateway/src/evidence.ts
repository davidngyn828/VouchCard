import {
  agentIdentities, authorizationRefusals, cardEvents, cardTransactions, decisionTimings, holds, intentClearances,
  ledgerTransactions, mandates, passkeys, principalKeys, virtualCards,
} from '@vouchcard/db';
import {
  decisionBytes, hashRequest, mandateBytes, verifyDecision, verifyMandate, verifyPasskey,
  type Decision, type PasskeyProof, type SignedMandate,
} from '@vouchcard/mandate-dsl';
import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { clock, HttpError, type GatewayDeps } from './context';
import { ledgerItems, type LedgerItem } from './ledger';
import { itsMandate } from './own';
import type { Session } from './session';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Enough to check a signature without VouchCard. */
export type Proof = {
  signedBytes: string;
  signature: string | PasskeyProof;
  publicKeyPem: string | null;
  rpId?: string;
  origin?: string;
};
export type Check = 'VERIFIES' | 'FAILS';
type Approval = 'UNDECIDED' | 'NOT_NEEDED' | 'DENIED_BY_RULES' | 'WAITING' | 'EXPIRED_UNANSWERED' | 'APPROVED' | 'REJECTED';

export type Evidence = {
  clearanceId: string;
  generatedAt: string;
  agent: { did: string; name: string };
  mandate: { signed: object; signature: Check; matchesRecord: boolean; passkeyRemoved: boolean; proof: Proof };
  request: { body: Record<string, unknown>; hash: string; hashMatches: boolean; receivedAt: string; traceId: string };
  decision: {
    approval: Approval;
    status: string;
    reasons: string[];
    verdict: object | null;
    originalReasonsLost: boolean;
    signature: Check | null;
    proof: Proof | null;
  };
  charges: {
    at: string; outcome: 'APPROVED' | 'DECLINED' | 'PENDING' | 'TIMED_OUT'; reasons: string[];
    amount: string | null; descriptor: string | null; mcc: string | null;
  }[];
  events: { at: string; type: string; outcome: string; flags: string[]; amount: string | null; authorizationId: string | null }[];
  ledger: LedgerItem[];
};

const check = (ok: boolean): Check => (ok ? 'VERIFIES' : 'FAILS');
const OUTCOME = { AUTHORIZED: 'APPROVED', DECLINED: 'DECLINED', PENDING: 'PENDING' } as const;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** A principal's passkey by credential id, removed ones included: what they signed still stands. */
async function passkeyOf(deps: GatewayDeps, principalKeyId: string, credentialId: string) {
  const [found] = await deps.db
    .select({ publicKeyPem: passkeys.publicKey, rpId: passkeys.rpId, origin: passkeys.origin, removedAt: passkeys.removedAt })
    .from(passkeys)
    .where(and(eq(passkeys.principalKeyId, principalKeyId), eq(passkeys.credentialId, credentialId)));
  return found && { ...found, credentialId };
}

async function checkMandate(
  deps: GatewayDeps,
  row: { id: string; document: unknown; principalKeyId: string; publicKey: string; principalId: string; did: string },
): Promise<Evidence['mandate']> {
  const signed = row.document as SignedMandate;
  const { mandate } = signed;
  const matchesRecord = mandate.mandate_id === row.id && mandate.agent_did === row.did && mandate.principal_id === row.principalId;
  const signedBytes = text(mandateBytes(mandate));
  if (!('passkey' in signed)) {
    return {
      signed, matchesRecord, passkeyRemoved: false, signature: check(verifyMandate(signed, row.publicKey)),
      proof: { signedBytes, signature: signed.signature, publicKeyPem: row.publicKey },
    };
  }
  const key = await passkeyOf(deps, row.principalKeyId, signed.passkey.credentialId);
  return {
    signed, matchesRecord, passkeyRemoved: Boolean(key?.removedAt),
    signature: check(Boolean(key) && verifyMandate(signed, key!)),
    proof: { signedBytes, signature: signed.passkey, publicKeyPem: key?.publicKeyPem ?? null, rpId: key?.rpId, origin: key?.origin },
  };
}

async function checkDecision(
  deps: GatewayDeps, stored: string, decision: Decision, principalKeyId: string, publicKey: string,
): Promise<{ signature: Check; proof: Proof }> {
  const bytes = decisionBytes(decision);
  const signedBytes = text(bytes);
  if (!stored.startsWith('{')) {
    return {
      signature: check(verifyDecision(decision, stored, publicKey)),
      proof: { signedBytes, signature: stored, publicKeyPem: publicKey },
    };
  }
  const passkey = JSON.parse(stored) as PasskeyProof;
  const key = await passkeyOf(deps, principalKeyId, passkey.credentialId);
  return {
    signature: check(Boolean(key) && verifyPasskey(bytes, passkey, key!)),
    proof: { signedBytes, signature: passkey, publicKeyPem: key?.publicKeyPem ?? null, rpId: key?.rpId, origin: key?.origin },
  };
}

function approvalOf(status: string, signed: boolean, expired: boolean, reasons: string[]): Approval {
  if (signed) return status === 'REJECTED' ? 'REJECTED' : 'APPROVED';
  if (status === 'PENDING_APPROVAL') return expired ? 'EXPIRED_UNANSWERED' : 'WAITING';
  if (status === 'EXPIRED') return 'EXPIRED_UNANSWERED';
  if (status === 'PROCESSING' || reasons.includes('INTERRUPTED')) return 'UNDECIDED';
  return status === 'DENIED' ? 'DENIED_BY_RULES' : 'NOT_NEEDED';
}

/** What the card issuer did with this purchase's single-use card, and what the ledger recorded. */
async function afterwards(deps: GatewayDeps, session: Session, clearanceId: string) {
  const { orgId } = session;
  const charged = await deps.db
    .select({
      at: cardTransactions.createdAt, state: cardTransactions.state, reasons: cardTransactions.reasons,
      amount: cardTransactions.amountMicros, descriptor: cardTransactions.merchantDescriptor, mcc: cardTransactions.mcc,
      txId: cardTransactions.issuerTxId,
    })
    .from(cardTransactions)
    .where(and(
      eq(cardTransactions.orgId, orgId), eq(cardTransactions.clearanceId, clearanceId), ne(cardTransactions.fingerprint, 'closed'),
    ));
  const refused = await deps.db
    .select({
      at: authorizationRefusals.createdAt, reasons: authorizationRefusals.reasons,
      amount: authorizationRefusals.amountMicros, txId: authorizationRefusals.issuerTxId,
    })
    .from(authorizationRefusals)
    .where(and(eq(authorizationRefusals.orgId, orgId), eq(authorizationRefusals.clearanceId, clearanceId)));
  // A request that timed out may have left nothing but its timing.
  const late = await deps.db.select({ at: decisionTimings.createdAt, txId: decisionTimings.ref }).from(decisionTimings)
    .where(and(
      eq(decisionTimings.orgId, orgId), eq(decisionTimings.clearanceId, clearanceId),
      eq(decisionTimings.kind, 'AUTHORIZATION'), eq(decisionTimings.outcome, 'TIMED_OUT'),
    ));
  const charges: Evidence['charges'] = [
    ...late.filter((t) => ![...charged, ...refused].some((c) => c.txId === t.txId)).map((t) => ({
      at: t.at.toISOString(), outcome: 'TIMED_OUT' as const, reasons: ['TIMEOUT'], amount: null, descriptor: null, mcc: null,
    })),
    ...charged.map((c) => ({
      at: c.at.toISOString(), outcome: OUTCOME[c.state], reasons: c.reasons, amount: c.amount.toString(),
      descriptor: c.descriptor, mcc: c.mcc,
    })),
    ...refused.filter((r) => !charged.some((c) => c.txId === r.txId)).map((r) => ({
      at: r.at.toISOString(), outcome: 'DECLINED' as const, reasons: r.reasons, amount: r.amount.toString(),
      descriptor: null, mcc: null,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at));

  // By the card, never by the authorization an event names: that can be another card's.
  const events = await deps.db
    .select({
      at: cardEvents.createdAt, type: cardEvents.type, outcome: cardEvents.outcome, flags: cardEvents.flags,
      amount: cardEvents.amountMicros, authorizationId: cardEvents.authorizationId, ledgerTxId: cardEvents.ledgerTxId,
      cardId: virtualCards.id,
    })
    .from(virtualCards)
    .innerJoin(cardEvents, and(
      eq(cardEvents.orgId, virtualCards.orgId),
      eq(cardEvents.provider, virtualCards.issuerProvider),
      sql`${cardEvents.payload} ->> 'card_token' = ${virtualCards.token}`,
    ))
    .where(and(eq(virtualCards.orgId, orgId), eq(virtualCards.clearanceId, clearanceId)))
    .orderBy(asc(cardEvents.createdAt));
  const [card] = await deps.db.select({ id: virtualCards.id }).from(virtualCards)
    .where(and(eq(virtualCards.orgId, orgId), eq(virtualCards.clearanceId, clearanceId)));

  const posted = events.flatMap((e) => (e.ledgerTxId ? [e.ledgerTxId] : []));
  const t = ledgerTransactions;
  const transactions = await deps.db.select({ id: t.id }).from(t).where(and(eq(t.orgId, orgId), or(
    inArray(t.holdId, deps.db.select({ id: holds.id }).from(holds).where(eq(holds.clearanceId, clearanceId))),
    card ? eq(t.cardRef, card.id) : undefined,
    posted.length ? inArray(t.id, posted) : undefined,
  )));

  return {
    charges,
    events: events.map((e) => ({
      at: e.at.toISOString(), type: e.type, outcome: e.outcome ?? 'PENDING', flags: e.flags,
      amount: e.amount?.toString() ?? null, authorizationId: e.authorizationId,
    })),
    ledger: (await ledgerItems(deps, session, transactions.map((row) => row.id))).reverse(),
  };
}

/** Everything stored about one of this principal's purchases, with each signature checked again now. */
export async function evidence(deps: GatewayDeps, session: Session, id: string): Promise<Evidence> {
  const missing = new HttpError(404, 'not found');
  if (!UUID.test(id)) throw missing;
  const [found] = await deps.db
    .select({
      clearance: intentClearances, mandateId: mandates.id, document: mandates.document, principalKeyId: principalKeys.id,
      publicKey: principalKeys.publicKey, principalId: principalKeys.principalId,
      did: agentIdentities.did, name: agentIdentities.name,
    })
    .from(intentClearances)
    .innerJoin(mandates, itsMandate)
    .innerJoin(principalKeys, eq(principalKeys.id, mandates.principalKeyId))
    .innerJoin(agentIdentities, eq(agentIdentities.id, intentClearances.agentId))
    .where(and(
      eq(intentClearances.id, id), eq(intentClearances.orgId, session.orgId),
      eq(mandates.principalKeyId, session.principalKeyId),
    ));
  if (!found) throw missing;

  const { clearance } = found;
  const body = clearance.request as Record<string, unknown>;
  const hash = hashRequest(body);
  const stored = clearance.decisionSignature;
  const approval = approvalOf(clearance.status, stored !== null, Boolean(clearance.expiresAt && clearance.expiresAt <= clock(deps)), clearance.reasons);
  const checked = stored === null ? null : await checkDecision(deps, stored, {
    clearanceId: id, requestHash: hash, maxMicros: clearance.maxMicros.toString(),
    decision: approval === 'REJECTED' ? 'REJECT' : 'APPROVE',
  }, found.principalKeyId, found.publicKey);

  return {
    clearanceId: id,
    generatedAt: clock(deps).toISOString(),
    agent: { did: found.did, name: found.name },
    mandate: await checkMandate(deps, { ...found, id: found.mandateId }),
    request: {
      body, hash, hashMatches: hash === clearance.requestHash,
      receivedAt: clearance.createdAt.toISOString(), traceId: clearance.traceId,
    },
    decision: {
      approval,
      status: approval === 'EXPIRED_UNANSWERED' ? 'EXPIRED' : clearance.status,
      reasons: clearance.reasons,
      verdict: clearance.verdict as object | null,
      // A check that fails after approval overwrites why approval was asked for.
      originalReasonsLost: stored !== null && clearance.status === 'DENIED',
      signature: checked?.signature ?? null,
      proof: checked?.proof ?? null,
    },
    ...(await afterwards(deps, session, id)),
  };
}
