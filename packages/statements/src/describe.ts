import { cardEvents, cardTransactions, intentClearances, payments, virtualCards, type statementLines } from '@vouchcard/db';
import { and, eq, inArray, sql, type Db } from './db';
import type { Movement } from './entries';

type Described = { kind: (typeof statementLines.$inferSelect)['kind']; description: string };

const EVENT = /^event:([^:]+):(.+)$/;
const X402 = 'x402:';

/** The merchant behind an issuer event, by way of its card. Never the card token. */
async function merchant(db: Db, orgId: string, provider: string, eventId: string): Promise<string | undefined> {
  const [card] = await db
    .select({ id: virtualCards.id, clearanceId: virtualCards.clearanceId })
    .from(cardEvents)
    .innerJoin(virtualCards, and(
      eq(virtualCards.token, sql`${cardEvents.payload} ->> 'card_token'`),
      eq(virtualCards.orgId, orgId),
    ))
    .where(and(eq(cardEvents.provider, provider), eq(cardEvents.eventId, eventId)));
  if (!card) return undefined;
  const [charge] = await db.select({ name: cardTransactions.merchantDescriptor }).from(cardTransactions)
    .where(and(eq(cardTransactions.cardId, card.id), sql`${cardTransactions.merchantDescriptor} <> ''`))
    .limit(1);
  if (charge) return charge.name;
  const [clearance] = await db.select({ name: intentClearances.merchantNameNormalized }).from(intentClearances)
    .where(eq(intentClearances.id, card.clearanceId));
  return clearance?.name;
}

/** Kind and description for each movement, as they stand now: a statement keeps them. */
export async function describe(db: Db, orgId: string, rows: Movement[]): Promise<Described[]> {
  const x402 = (row: Movement) => row.type === 'CAPTURE_PARTIAL' && row.externalRef?.startsWith(X402) === true;
  const ids = rows.filter(x402).map((row) => row.externalRef!.slice(X402.length));
  const paid = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 1000) {
    const found = await db.select({ id: payments.id, payTo: payments.payTo }).from(payments)
      .where(and(eq(payments.orgId, orgId), inArray(payments.id, ids.slice(i, i + 1000))));
    for (const payment of found) paid.set(payment.id, payment.payTo);
  }

  const described: Described[] = [];
  for (const row of rows) {
    const ref = row.externalRef ?? '';
    const event = EVENT.exec(ref);
    if (x402(row)) {
      described.push({ kind: 'X402', description: paid.get(ref.slice(X402.length)) ?? ref });
    } else if (event && ['CAPTURE_PARTIAL', 'FORCE_POST', 'REFUND'].includes(row.type)) {
      const name = await merchant(db, orgId, event[1]!, event[2]!);
      described.push({ kind: row.type === 'REFUND' ? 'REFUND' : 'CARD', description: name ?? ref });
    } else if (row.type === 'REPAY_BALANCE') {
      described.push({ kind: 'REPAYMENT', description: ref.replace(/^bank:/, '') });
    } else {
      described.push({ kind: row.type === 'REFUND' ? 'REFUND' : 'OTHER', description: ref });
    }
  }
  return described;
}
