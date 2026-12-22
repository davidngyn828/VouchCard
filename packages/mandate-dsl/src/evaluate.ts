import { parseMicros, type Micros } from './money';
import type { PasskeyKey } from './passkey';
import { signedMandateSchema } from './schema';
import { verifyMandate } from './signing';

export type SpendContext = {
  now: Date;
  agentDid: string;
  amount: Micros;
  currency: string;
  channel: 'card' | 'micro';
  mcc?: string;
  spentToday: Micros;
  spentThisMonth: Micros;
  revoked: boolean;
  firstTimeMerchant?: boolean;
  /** The address being paid, lowercase. Micro-payments only. */
  payee?: string;
};

export type Reason =
  | 'MALFORMED' | 'BAD_SIGNATURE' | 'REVOKED' | 'EXPIRED' | 'WRONG_AGENT' | 'CURRENCY_NOT_ALLOWED'
  | 'INVALID_AMOUNT' | 'MCC_BLOCKED' | 'MCC_NOT_ALLOWED' | 'MCC_MISSING' | 'MICRO_NOT_ALLOWED'
  | 'OVER_PER_TX' | 'OVER_DAILY' | 'OVER_MONTHLY' | 'ESCALATE_AMOUNT' | 'ESCALATE_FIRST_MERCHANT';

export type Evaluation = { decision: 'ALLOW' | 'ESCALATE' | 'DENY'; reasons: Reason[] };

const deny = (...reasons: Reason[]): Evaluation => ({ decision: 'DENY', reasons });

export function evaluateMandate(signed: unknown, signer: string | PasskeyKey, ctx: SpendContext): Evaluation {
  const parsed = signedMandateSchema.safeParse(signed);
  if (!parsed.success) return deny('MALFORMED');
  if (!verifyMandate(parsed.data, signer)) return deny('BAD_SIGNATURE');
  const m = parsed.data.mandate;
  // Context comes from callers too: a number or padded MCC would slip past the blocked list.
  const badMcc = ctx.mcc !== undefined && (typeof ctx.mcc !== 'string' || !/^\d{4}$/.test(ctx.mcc));
  if (typeof ctx.amount !== 'bigint' || (ctx.channel === 'card' && badMcc)) return deny('MALFORMED');

  const denials: Reason[] = [];
  if (ctx.revoked) denials.push('REVOKED');
  // An invalid clock compares false, so test for "still valid" to fail closed.
  if (!(ctx.now.getTime() < Date.parse(m.expires_at))) denials.push('EXPIRED');
  if (ctx.agentDid !== m.agent_did) denials.push('WRONG_AGENT');
  if (!(m.allowed_currencies as string[]).includes(ctx.currency)) denials.push('CURRENCY_NOT_ALLOWED');
  if (ctx.amount <= 0n) denials.push('INVALID_AMOUNT');

  if (ctx.channel === 'card') {
    if (!ctx.mcc) denials.push('MCC_MISSING');
    else if (m.blocked_mccs.includes(ctx.mcc)) denials.push('MCC_BLOCKED');
    else if (m.allowed_mccs && !m.allowed_mccs.includes(ctx.mcc)) denials.push('MCC_NOT_ALLOWED');
  } else if (m.allowed_mccs && m.allow_micro !== true) {
    denials.push('MICRO_NOT_ALLOWED');
  }

  if (ctx.amount > parseMicros(m.max_per_tx)) denials.push('OVER_PER_TX');
  if (ctx.spentToday + ctx.amount > parseMicros(m.daily_limit)) denials.push('OVER_DAILY');
  if (ctx.spentThisMonth + ctx.amount > parseMicros(m.monthly_cap)) denials.push('OVER_MONTHLY');
  if (denials.length > 0) return deny(...denials);

  const escalations: Reason[] = [];
  const { amount_over, first_time_merchant } = m.escalation;
  if (amount_over !== undefined && ctx.amount > parseMicros(amount_over)) escalations.push('ESCALATE_AMOUNT');
  const listed = ctx.payee !== undefined && m.allowed_payees?.includes(ctx.payee) === true;
  if (first_time_merchant && ctx.firstTimeMerchant !== false && !listed) escalations.push('ESCALATE_FIRST_MERCHANT');
  return escalations.length > 0
    ? { decision: 'ESCALATE', reasons: escalations }
    : { decision: 'ALLOW', reasons: [] };
}
