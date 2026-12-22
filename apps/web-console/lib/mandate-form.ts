import { mandateSchema, SUGGESTED_BLOCKED_MCCS, type Mandate } from '@vouchcard/mandate-dsl/schema';
import { toDollars, toMicros } from './money';

export type FormValues = {
  agentDid: string;
  maxPerTx: string;
  dailyLimit: string;
  monthlyCap: string;
  /** yyyy-mm-dd; the mandate runs to the end of that day, UTC. */
  expiresOn: string;
  objective: string;
  blockedMccs: string;
  allowedMccs: string;
  /** Empty: no approval threshold. */
  amountOver: string;
  firstTimeMerchant: boolean;
  allowMicro: boolean;
};

export const emptyForm: FormValues = {
  agentDid: '', maxPerTx: '', dailyLimit: '', monthlyCap: '', expiresOn: '', objective: '',
  blockedMccs: SUGGESTED_BLOCKED_MCCS.join(', '), allowedMccs: '', amountOver: '', firstTimeMerchant: false, allowMicro: true,
};

/** The form as it stands for the mandate being replaced. */
export function formFrom(m: Mandate): FormValues {
  return {
    agentDid: m.agent_did,
    maxPerTx: toDollars(m.max_per_tx),
    dailyLimit: toDollars(m.daily_limit),
    monthlyCap: toDollars(m.monthly_cap),
    expiresOn: m.expires_at.slice(0, 10),
    objective: m.semantic_objective,
    blockedMccs: m.blocked_mccs.join(', '),
    allowedMccs: m.allowed_mccs?.join(', ') ?? '',
    amountOver: m.escalation.amount_over ? toDollars(m.escalation.amount_over) : '',
    firstTimeMerchant: m.escalation.first_time_merchant === true,
    // Under a list of allowed categories, saying nothing means off.
    allowMicro: !m.allowed_mccs || m.allow_micro === true,
  };
}

const categories = (text: string): string[] | null => {
  const codes = text.split(/[\s,]+/).filter(Boolean);
  return codes.every((code) => /^\d{4}$/.test(code)) ? codes : null;
};

/** The end of that day, or null if it is not a real day still to come. */
const endOfDay = (day: string): string | null => {
  const iso = `${day}T23:59:59.000Z`;
  const time = Date.parse(iso);
  return !Number.isNaN(time) && new Date(time).toISOString() === iso && time > Date.now() ? iso : null;
};

export function buildMandate(
  values: FormValues,
  context: { principalId: string; replacing?: Mandate },
): { mandate: Mandate } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const fail = (field: string, message: string) => {
    errors[field] = message;
    return '';
  };
  const amount = (field: 'maxPerTx' | 'dailyLimit' | 'monthlyCap' | 'amountOver') =>
    toMicros(values[field]) ?? fail(field, 'Enter dollars, such as 250 or 19.99, without commas.');
  const codes = (field: 'blockedMccs' | 'allowedMccs') => {
    const list = categories(values[field]);
    if (!list) fail(field, 'Categories are four-digit codes, separated by commas.');
    return list ?? [];
  };

  const { replacing } = context;
  const agentDid = replacing?.agent_did ?? values.agentDid;
  if (!agentDid) fail('agentDid', 'Choose an agent.');
  const objective = values.objective.trim();
  if (!objective) fail('objective', 'Say what the agent may buy.');
  // An unchanged date keeps the old mandate's exact time.
  const expiresAt = replacing && values.expiresOn === replacing.expires_at.slice(0, 10) && Date.parse(replacing.expires_at) > Date.now()
    ? replacing.expires_at
    : endOfDay(values.expiresOn) ?? fail('expiresOn', 'Choose a date still to come.');
  const max = amount('maxPerTx');
  const daily = amount('dailyLimit');
  const monthly = amount('monthlyCap');
  const over = values.amountOver === '' ? undefined : amount('amountOver');
  const blocked = codes('blockedMccs');
  const allowed = codes('allowedMccs');
  if (Object.keys(errors).length > 0) return { errors };

  const mandate: Mandate = {
    version: 1,
    mandate_id: crypto.randomUUID(),
    principal_id: context.principalId,
    agent_did: agentDid,
    ...(replacing ? { supersedes: replacing.mandate_id } : {}),
    max_per_tx: max,
    daily_limit: daily,
    monthly_cap: monthly,
    ...(allowed.length > 0 ? { allowed_mccs: allowed } : {}),
    blocked_mccs: blocked,
    allowed_currencies: ['USD'],
    // Without a list of allowed categories the switch does nothing, so do not record an "off" that is not.
    allow_micro: allowed.length > 0 ? values.allowMicro : true,
    ...(replacing?.allowed_payees ? { allowed_payees: replacing.allowed_payees } : {}),
    expires_at: expiresAt,
    semantic_objective: objective,
    escalation: {
      ...(over !== undefined ? { amount_over: over } : {}),
      ...(values.firstTimeMerchant ? { first_time_merchant: true } : {}),
    },
  };
  const checked = mandateSchema.safeParse(mandate);
  return checked.success ? { mandate } : { errors: { form: 'These settings are not a valid mandate.' } };
}
