import {
  authorizationRefusals, cardEvents, cardTransactions, decisionTimings, intentClearances, mandates, payments, virtualCards,
} from '@vouchcard/db';
import { and, desc, eq, gt, ne, notExists, sql, type SQL } from 'drizzle-orm';
import { clock, type GatewayDeps } from './context';
import { itsMandate } from './own';
import type { Session } from './session';

const LIMIT = 100;
const DAY = 24 * 60 * 60_000;

export type ActivityItem = {
  id: string;
  at: string;
  kind: 'PURCHASE' | 'AUTHORIZATION' | 'CAPTURE' | 'REVERSAL' | 'REFUND' | 'MICRO_PAYMENT';
  outcome: string;
  reasons: string[];
  merchant: string;
  amount: string | null;
  ms: number | null;
  clearanceId: string | null;
};
export type CardTimes = { median: number | null; p99: number | null; count: number };

const merchant = sql<string>`coalesce(${intentClearances.request} #>> '{merchant,name}', ${intentClearances.merchantNameNormalized})`;

/** Expiry is written when a request is next read by the gatekeeper; here it is only worked out. */
const status = (now: Date) => sql<string>`case when ${intentClearances.status} = 'PENDING_APPROVAL'
  and ${intentClearances.expiresAt} <= ${now.toISOString()} then 'EXPIRED' else ${intentClearances.status} end`;

const timingOf = (kind: 'CLEARANCE' | 'AUTHORIZATION', ref: SQL) =>
  and(eq(decisionTimings.kind, kind), eq(decisionTimings.ref, ref));

/** A card charge's row, or a refusal's, with the same transaction id. Settlement's closing rows are not charges. */
const hasTransaction = (deps: GatewayDeps, ref: SQL) => deps.db.select({ one: sql`1` }).from(cardTransactions)
  .where(and(
    eq(cardTransactions.clearanceId, intentClearances.id), sql`${cardTransactions.issuerTxId} = ${ref}`,
    ne(cardTransactions.fingerprint, 'closed'),
  ));
const hasRefusal = (deps: GatewayDeps, ref: SQL) => deps.db.select({ one: sql`1` }).from(authorizationRefusals)
  .where(and(eq(authorizationRefusals.clearanceId, intentClearances.id), sql`${authorizationRefusals.issuerTxId} = ${ref}`));

/** One row's part of the fingerprint: what would change how it reads. */
const key = (...parts: unknown[]) => sql<string>`concat_ws(':', ${sql.join(parts.map((part) => sql`${part}`), sql`, `)})`.as('k');

/**
 * The newest rows of each source that are this principal's, each with its key. The list and the check
 * for changes read the same queries, so they cannot come to disagree about what is in it.
 */
function sources(deps: GatewayDeps, { orgId, principalKeyId }: Session) {
  const mine = eq(mandates.principalKeyId, principalKeyId);
  const outcome = status(clock(deps));
  const request = { clearanceId: intentClearances.id, merchant: merchant.as('merchant') };
  return {
    purchases: deps.db.select({
      ...request, at: intentClearances.createdAt, outcome: outcome.as('outcome'), reasons: intentClearances.reasons,
      amount: intentClearances.requestedMicros, ms: decisionTimings.ms,
      k: key(sql`'p'`, intentClearances.id, outcome, decisionTimings.ms),
    }).from(intentClearances)
      .innerJoin(mandates, itsMandate)
      .leftJoin(decisionTimings, timingOf('CLEARANCE', sql`${intentClearances.id}::text`))
      .where(and(eq(intentClearances.orgId, orgId), mine))
      .orderBy(desc(intentClearances.createdAt)).limit(LIMIT),

    charges: deps.db.select({
      clearanceId: intentClearances.id, merchant: cardTransactions.merchantDescriptor, ref: cardTransactions.issuerTxId,
      at: cardTransactions.createdAt, state: cardTransactions.state, reasons: cardTransactions.reasons,
      amount: cardTransactions.amountMicros, ms: decisionTimings.ms,
      k: key(sql`'c'`, cardTransactions.issuerTxId, cardTransactions.state, decisionTimings.ms),
    }).from(cardTransactions)
      .innerJoin(intentClearances, eq(intentClearances.id, cardTransactions.clearanceId))
      .innerJoin(mandates, itsMandate)
      .leftJoin(decisionTimings, timingOf('AUTHORIZATION', sql`${cardTransactions.issuerTxId}`))
      // Settlement's own rows, which only close an authorization, are not charges.
      .where(and(eq(cardTransactions.orgId, orgId), ne(cardTransactions.fingerprint, 'closed'), mine))
      .orderBy(desc(cardTransactions.createdAt)).limit(LIMIT),

    refusals: deps.db.select({
      ...request, ref: authorizationRefusals.issuerTxId, at: authorizationRefusals.createdAt,
      reasons: authorizationRefusals.reasons, amount: authorizationRefusals.amountMicros, ms: decisionTimings.ms,
      k: key(sql`'r'`, authorizationRefusals.issuerTxId, decisionTimings.ms),
    }).from(authorizationRefusals)
      .innerJoin(intentClearances, eq(intentClearances.id, authorizationRefusals.clearanceId))
      .innerJoin(mandates, itsMandate)
      .leftJoin(decisionTimings, timingOf('AUTHORIZATION', sql`${authorizationRefusals.issuerTxId}`))
      .where(and(
        eq(authorizationRefusals.orgId, orgId), mine,
        notExists(hasTransaction(deps, sql`${authorizationRefusals.issuerTxId}`)),
      ))
      .orderBy(desc(authorizationRefusals.createdAt)).limit(LIMIT),

    timeouts: deps.db.select({
      ...request, ref: decisionTimings.ref, at: decisionTimings.createdAt, ms: decisionTimings.ms,
      k: key(sql`'t'`, decisionTimings.ref),
    }).from(decisionTimings)
      .innerJoin(intentClearances, eq(intentClearances.id, decisionTimings.clearanceId))
      .innerJoin(mandates, itsMandate)
      .where(and(
        eq(decisionTimings.orgId, orgId), eq(decisionTimings.kind, 'AUTHORIZATION'),
        eq(decisionTimings.outcome, 'TIMED_OUT'), mine,
        notExists(hasTransaction(deps, sql`${decisionTimings.ref}`)),
        notExists(hasRefusal(deps, sql`${decisionTimings.ref}`)),
      ))
      .orderBy(desc(decisionTimings.createdAt)).limit(LIMIT),

    // By the card, never by the authorization an event names: that can be another card's.
    events: deps.db.select({
      ...request, id: cardEvents.id, at: cardEvents.createdAt, type: cardEvents.type, outcome: cardEvents.outcome,
      flags: cardEvents.flags, amount: cardEvents.amountMicros, k: key(sql`'e'`, cardEvents.id, cardEvents.outcome),
    }).from(cardEvents)
      .innerJoin(virtualCards, and(
        eq(virtualCards.token, sql`${cardEvents.payload} ->> 'card_token'`),
        eq(virtualCards.issuerProvider, cardEvents.provider),
        eq(virtualCards.orgId, cardEvents.orgId),
      ))
      .innerJoin(intentClearances, eq(intentClearances.id, virtualCards.clearanceId))
      .innerJoin(mandates, itsMandate)
      .where(and(eq(cardEvents.orgId, orgId), mine))
      .orderBy(desc(cardEvents.createdAt)).limit(LIMIT),

    micro: deps.db.select({
      id: payments.id, at: payments.createdAt, state: payments.state, reasons: payments.reasons,
      payTo: payments.payTo, amount: payments.amountMicros, k: key(sql`'m'`, payments.id, payments.state),
    }).from(payments)
      .innerJoin(mandates, and(
        eq(mandates.id, payments.mandateId), eq(mandates.agentId, payments.agentId), eq(mandates.orgId, payments.orgId),
      ))
      .where(and(eq(payments.orgId, orgId), mine))
      .orderBy(desc(payments.createdAt)).limit(LIMIT),
  };
}

const AUTHORIZATION_OUTCOME = { AUTHORIZED: 'APPROVED', DECLINED: 'DECLINED', PENDING: 'PENDING' } as const;
const EVENT_KIND = { capture: 'CAPTURE', reversal: 'REVERSAL', refund: 'REFUND' } as const;

export async function activity(deps: GatewayDeps, session: Session): Promise<ActivityItem[]> {
  const from = sources(deps, session);
  // One at a time: an open page must never hold several of the gateway's connections at once.
  const purchases = await from.purchases;
  const charges = await from.charges;
  const refusals = await from.refusals;
  const timeouts = await from.timeouts;
  const events = await from.events;
  const micro = await from.micro;

  const item = (row: { at: Date; amount?: bigint | null }, rest: Omit<ActivityItem, 'at' | 'amount'>): ActivityItem =>
    ({ ...rest, at: row.at.toISOString(), amount: row.amount?.toString() ?? null });

  const items = [
    ...purchases.map((r) => item(r, {
      id: `purchase:${r.clearanceId}`, kind: 'PURCHASE', outcome: r.outcome, reasons: r.reasons,
      merchant: r.merchant, ms: r.ms, clearanceId: r.clearanceId,
    })),
    ...charges.map((r) => item(r, {
      id: `auth:${r.ref}`, kind: 'AUTHORIZATION', outcome: AUTHORIZATION_OUTCOME[r.state], reasons: r.reasons,
      merchant: r.merchant, ms: r.ms, clearanceId: r.clearanceId,
    })),
    ...refusals.map((r) => item(r, {
      id: `auth:${r.ref}`, kind: 'AUTHORIZATION', outcome: 'DECLINED', reasons: r.reasons,
      merchant: r.merchant, ms: r.ms, clearanceId: r.clearanceId,
    })),
    ...timeouts.map((r) => item(r, {
      id: `auth:${r.ref}`, kind: 'AUTHORIZATION', outcome: 'TIMED_OUT', reasons: ['TIMEOUT'],
      merchant: r.merchant, ms: r.ms, clearanceId: r.clearanceId,
    })),
    ...events.map((r) => item(r, {
      id: `event:${r.id}`, kind: EVENT_KIND[r.type as keyof typeof EVENT_KIND], outcome: r.outcome ?? 'PENDING',
      reasons: r.flags, merchant: r.merchant, ms: null, clearanceId: r.clearanceId,
    })),
    ...micro.map((r) => item(r, {
      id: `payment:${r.id}`, kind: 'MICRO_PAYMENT', outcome: r.state, reasons: r.reasons,
      merchant: r.payTo, ms: null, clearanceId: null,
    })),
  ];
  return items.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id)).slice(0, LIMIT);
}

/** Changes exactly when the list would. One query, and only the keys come back. */
export async function activityVersion(deps: GatewayDeps, session: Session): Promise<string> {
  const union = sql.join(
    Object.values(sources(deps, session)).map((query, i) => sql`select k from ${query.as(`s${i}`)}`), sql` union all `,
  );
  const { rows } = await deps.db.execute<{ version: string }>(
    sql`select md5(coalesce(string_agg(x.k, ',' order by x.k), '')) as version from (${union}) x`,
  );
  return rows[0]!.version;
}

/** How long this principal's card decisions took over the last day. */
export async function cardTimes(deps: GatewayDeps, { orgId, principalKeyId }: Session): Promise<CardTimes> {
  const at = (p: number) => sql<number | null>`percentile_disc(${sql.raw(String(p))}) within group (order by ${decisionTimings.ms})`;
  const [row] = await deps.db.select({ median: at(0.5), p99: at(0.99), count: sql<number>`count(*)::int` })
    .from(decisionTimings)
    .innerJoin(intentClearances, eq(intentClearances.id, decisionTimings.clearanceId))
    .innerJoin(mandates, itsMandate)
    .where(and(
      eq(decisionTimings.orgId, orgId), eq(decisionTimings.kind, 'AUTHORIZATION'),
      gt(decisionTimings.createdAt, new Date(clock(deps).getTime() - DAY)), eq(mandates.principalKeyId, principalKeyId),
    ));
  return row!;
}
