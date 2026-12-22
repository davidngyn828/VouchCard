import {
  cardEvents, holds, intentClearances, ledgerAccounts, ledgerEntries, ledgerTransactions, mandates, virtualCards,
} from '@vouchcard/db';
import { effect, type Balances } from '@vouchcard/ledger-service';
import { describe } from '@vouchcard/statements';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { clock, HttpError, type GatewayDeps } from './context';
import { itsMandate } from './own';
import type { Session } from './session';

const PAGE = 50;
const DAY = 24 * 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The kinds whose description names a merchant, payee or payment. Others only repeat a reference. */
const NAMED = new Set(['CARD', 'X402', 'REFUND', 'REPAYMENT']);

export type LedgerItem = {
  id: string;
  at: string;
  type: string;
  status: 'POSTED' | 'REJECTED';
  amount: string;
  reasons: string[];
  flags: string[];
  description: string | null;
  entries: { account: string; direction: 'DEBIT' | 'CREDIT'; amount: string }[];
  /** Only where the purchase is this principal's own. */
  clearanceId: string | null;
};

/** Which of this principal's purchases each transaction belongs to. */
async function purchases(
  deps: GatewayDeps,
  { orgId, principalKeyId }: Session,
  rows: { id: string; holdId: string | null; cardRef: string | null }[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const ids = rows.map((row) => row.id);
  const holdIds = rows.flatMap((row) => (row.holdId ? [row.holdId] : []));
  const cardIds = rows.flatMap((row) => (row.cardRef && UUID.test(row.cardRef) ? [row.cardRef] : []));

  if (holdIds.length) {
    const held = await deps.db.select({ holdId: holds.id, clearanceId: holds.clearanceId }).from(holds)
      .where(and(eq(holds.orgId, orgId), inArray(holds.id, holdIds)));
    for (const row of rows) {
      const clearanceId = held.find((h) => h.holdId === row.holdId)?.clearanceId;
      if (clearanceId) found.set(row.id, clearanceId);
    }
  }
  const events = await deps.db.select({ txId: cardEvents.ledgerTxId, clearanceId: virtualCards.clearanceId })
    .from(cardEvents)
    .innerJoin(virtualCards, and(
      eq(virtualCards.token, sql`${cardEvents.payload} ->> 'card_token'`),
      eq(virtualCards.issuerProvider, cardEvents.provider),
      eq(virtualCards.orgId, cardEvents.orgId),
    ))
    .where(and(eq(cardEvents.orgId, orgId), inArray(cardEvents.ledgerTxId, ids)));
  for (const event of events) if (!found.has(event.txId!)) found.set(event.txId!, event.clearanceId);
  if (cardIds.length) {
    const cards = await deps.db.select({ id: virtualCards.id, clearanceId: virtualCards.clearanceId }).from(virtualCards)
      .where(and(eq(virtualCards.orgId, orgId), inArray(virtualCards.id, cardIds)));
    for (const row of rows) {
      const card = cards.find((c) => c.id === row.cardRef);
      if (card && !found.has(row.id)) found.set(row.id, card.clearanceId);
    }
  }

  if (!found.size) return found;
  const own = new Set((await deps.db.select({ id: intentClearances.id }).from(intentClearances)
    .innerJoin(mandates, itsMandate)
    .where(and(
      eq(intentClearances.orgId, orgId), eq(mandates.principalKeyId, principalKeyId),
      inArray(intentClearances.id, [...new Set(found.values())]),
    ))).map((row) => row.id));
  return new Map([...found].filter(([, clearanceId]) => own.has(clearanceId)));
}

/** These transactions of the organization's ledger with both sides of each, newest first. */
export async function ledgerItems(deps: GatewayDeps, session: Session, ids: string[]): Promise<LedgerItem[]> {
  if (!ids.length) return [];
  const { orgId } = session;
  const t = ledgerTransactions;
  const rows = await deps.db
    .select({
      id: t.id, at: t.createdAt, type: t.type, status: t.status, amount: t.amountMicros, reasons: t.reasons,
      flags: t.flags, externalRef: t.externalRef, holdId: t.holdId, cardRef: t.cardRef,
    })
    .from(t).where(and(eq(t.orgId, orgId), inArray(t.id, ids))).orderBy(desc(t.createdAt), desc(t.id));
  const entries = await deps.db
    .select({
      txId: ledgerEntries.ledgerTxId, account: ledgerAccounts.accountType,
      direction: ledgerEntries.direction, amount: ledgerEntries.amountMicros,
    })
    .from(ledgerEntries)
    .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.id, ledgerEntries.accountId), eq(ledgerAccounts.orgId, orgId)))
    .where(inArray(ledgerEntries.ledgerTxId, ids))
    .orderBy(desc(ledgerEntries.direction), ledgerAccounts.accountType);
  const names = await describe(deps.db, orgId, rows.map((row) => ({
    id: row.id, type: row.type, externalRef: row.externalRef, at: row.at, amountMicros: row.amount,
  })));
  const bought = await purchases(deps, session, rows);

  return rows.map((row, i) => ({
    id: row.id,
    at: row.at.toISOString(),
    type: row.type,
    status: row.status,
    amount: row.amount.toString(),
    reasons: row.reasons,
    flags: row.flags,
    description: NAMED.has(names[i]!.kind) ? names[i]!.description : null,
    entries: entries.filter((e) => e.txId === row.id)
      .map((e) => ({ account: e.account, direction: e.direction, amount: e.amount.toString() })),
    clearanceId: bought.get(row.id) ?? null,
  }));
}

export async function listLedger(deps: GatewayDeps, session: Session, before?: string) {
  const t = ledgerTransactions;
  const mine = eq(t.orgId, session.orgId);
  if (before !== undefined) {
    const [cursor] = UUID.test(before)
      ? await deps.db.select({ id: t.id }).from(t).where(and(mine, eq(t.id, before)))
      : [];
    if (!cursor) throw new HttpError(404, 'not found');
  }
  // Compared in the database, which keeps microseconds that a Date would lose.
  const older = before && sql`(${t.createdAt}, ${t.id}) < (select created_at, id from ledger_transactions where id = ${before})`;
  const rows = await deps.db.select({ id: t.id }).from(t).where(and(mine, older || undefined))
    .orderBy(desc(t.createdAt), desc(t.id)).limit(PAGE + 1);
  const ids = rows.slice(0, PAGE).map((row) => row.id);
  return { items: await ledgerItems(deps, session, ids), next: rows.length > PAGE ? ids.at(-1)! : null };
}

export type Point = { date: string } & { [K in keyof Balances]: string };

/** The balances at the end of each of the last `days` days (UTC), added up from the entries. */
export async function ledgerHistory(deps: GatewayDeps, { orgId }: Session, days: number): Promise<{ points: Point[] }> {
  const today = Math.floor(clock(deps).getTime() / DAY) * DAY;
  const dates = Array.from({ length: days }, (_, i) => new Date(today - (days - 1 - i) * DAY).toISOString().slice(0, 10));
  const from = `${dates[0]}T00:00:00Z`;
  // Everything older than the window adds up under no day.
  const day = sql<string | null>`case when ${ledgerTransactions.createdAt} >= ${sql.raw(`'${from}'`)}
    then to_char(${ledgerTransactions.createdAt} at time zone 'UTC', 'YYYY-MM-DD') end`;
  const rows = await deps.db
    .select({
      day, account: ledgerAccounts.accountType, direction: ledgerEntries.direction,
      total: sql<string>`sum(${ledgerEntries.amountMicros})`,
    })
    .from(ledgerEntries)
    .innerJoin(ledgerAccounts, and(eq(ledgerAccounts.id, ledgerEntries.accountId), eq(ledgerAccounts.orgId, orgId)))
    .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.ledgerTxId))
    .groupBy(sql`1`, ledgerAccounts.accountType, ledgerEntries.direction);
  if (!rows.length) return { points: [] };

  const running: Balances = { limit: 0n, available: 0n, held: 0n, receivable: 0n };
  const add = (match: (day: string | null) => boolean) => {
    for (const row of rows.filter((r) => match(r.day))) {
      const { field, delta } = effect(row.account, row.direction, BigInt(row.total));
      running[field] += delta;
    }
  };
  add((d) => d === null);
  return {
    points: dates.map((date, i) => {
      // The last point takes whatever a clock dates later, so that it is the balance now.
      add((d) => d !== null && (i === dates.length - 1 ? d >= date : d === date));
      return {
        date, limit: running.limit.toString(), available: running.available.toString(),
        held: running.held.toString(), receivable: running.receivable.toString(),
      };
    }),
  };
}
