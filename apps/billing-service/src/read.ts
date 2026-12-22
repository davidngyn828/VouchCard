import { statementLines, statements, type Db } from '@vouchcard/db';
import { HttpError } from '@vouchcard/request-auth';
import { statementStatus, statementStatuses, type Status } from '@vouchcard/statements';
import { and, asc, desc, eq, sql } from 'drizzle-orm';

export const PAGE_SIZE = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Statement = typeof statements.$inferSelect;

function view(statement: Statement, status: Status) {
  const { id, month, openingMicros, closingMicros, amountDueMicros, dueAt, issuedAt } = statement;
  return {
    id,
    month,
    openingBalance: String(openingMicros),
    closingBalance: String(closingMicros),
    amountDue: String(amountDueMicros),
    dueAt,
    issuedAt,
    ...status,
  };
}

export async function listStatements(db: Db, orgId: string, now: Date) {
  const rows = await db.select().from(statements).where(eq(statements.orgId, orgId)).orderBy(desc(statements.month));
  const status = await statementStatuses(db, orgId, rows, now);
  return { statements: rows.map((row, i) => view(row, status[i]!)) };
}

export async function getStatement(db: Db, orgId: string, id: string, page: number, now: Date) {
  const missing = new HttpError(404, 'not found');
  if (!UUID.test(id)) throw missing;
  const [statement] = await db.select().from(statements).where(and(eq(statements.id, id), eq(statements.orgId, orgId)));
  if (!statement) throw missing;

  const own = eq(statementLines.statementId, statement.id);
  const total = sql<string>`sum(${statementLines.amountMicros})`;
  const byKind = await db.select({ kind: statementLines.kind, total }).from(statementLines).where(own)
    .groupBy(statementLines.kind);
  const sellers = await db
    .select({ seller: statementLines.description, count: sql<number>`count(*)::int`, amount: total })
    .from(statementLines).where(and(own, eq(statementLines.kind, 'X402')))
    .groupBy(statementLines.description)
    .orderBy(sql`${total} desc`, asc(statementLines.description));
  const lines = await db.select().from(statementLines).where(own)
    .orderBy(asc(statementLines.at), asc(statementLines.id))
    .limit(PAGE_SIZE + 1).offset((page - 1) * PAGE_SIZE);

  return {
    statement: view(statement, await statementStatus(db, statement, now)),
    totals: Object.fromEntries(byKind.map((row) => [row.kind, row.total])),
    x402BySeller: sellers,
    lines: lines.slice(0, PAGE_SIZE).map((line) => ({
      at: line.at, kind: line.kind, amount: String(line.amountMicros), description: line.description,
    })),
    ...(lines.length > PAGE_SIZE ? { nextPage: page + 1 } : {}),
  };
}
