import { intentClearances, mandates } from '@vouchcard/db';
import { and, eq } from 'drizzle-orm';

/** A request joined to its mandate. With the principal's key on the mandate, it is theirs. */
export const itsMandate = and(
  eq(mandates.id, intentClearances.mandateId),
  eq(mandates.agentId, intentClearances.agentId),
  eq(mandates.orgId, intentClearances.orgId),
);
