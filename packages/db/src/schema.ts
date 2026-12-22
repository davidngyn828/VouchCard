import { sql } from 'drizzle-orm';
import {
  bigint, boolean, check, customType, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid, type AnyPgColumn,
} from 'drizzle-orm/pg-core';

const xid8 = customType<{ data: string }>({ dataType: () => 'xid8' });

const id = () => uuid('id').primaryKey().defaultRandom();
const micros = (name: string) => bigint(name, { mode: 'bigint' }).notNull();
const at = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => at('created_at').notNull().defaultNow();
const orgId = () => uuid('org_id').notNull().references(() => organizations.id);

export const organizations = pgTable('organizations', {
  id: id(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

export const principalKeys = pgTable('principal_keys', {
  id: id(),
  orgId: orgId(),
  principalId: uuid('principal_id').notNull(),
  publicKey: text('public_key').notNull(),
  createdAt: createdAt(),
}, (t) => [unique().on(t.orgId, t.principalId)]);

/** A principal's WebAuthn credentials. Removed ones stay: mandates they signed are still checked. */
export const passkeys = pgTable('passkeys', {
  id: id(),
  orgId: orgId(),
  principalKeyId: uuid('principal_key_id').notNull().references(() => principalKeys.id),
  credentialId: text('credential_id').notNull().unique(),
  publicKey: text('public_key').notNull(),
  rpId: text('rp_id').notNull(),
  origin: text('origin').notNull(),
  name: text('name').notNull(),
  createdAt: createdAt(),
  removedAt: at('removed_at'),
});

/** One-time codes that let a principal register a passkey. Only the hash is kept. */
export const registrationCodes = pgTable('registration_codes', {
  codeHash: text('code_hash').primaryKey(),
  orgId: orgId(),
  principalKeyId: uuid('principal_key_id').notNull().references(() => principalKeys.id),
  expiresAt: at('expires_at').notNull(),
  usedAt: at('used_at'),
  createdAt: createdAt(),
});

export const agentIdentities = pgTable('agent_identities', {
  id: id(),
  orgId: orgId(),
  did: text('did').notNull(),
  name: text('name').notNull(),
  publicKey: text('public_key'),
  status: text('status', { enum: ['ACTIVE', 'SUSPENDED'] }).notNull().default('ACTIVE'),
  createdAt: createdAt(),
}, (t) => [unique().on(t.orgId, t.did), check('agent_status', sql`${t.status} in ('ACTIVE','SUSPENDED')`)]);

export const mandates = pgTable('mandates', {
  id: uuid('id').primaryKey(),
  orgId: orgId(),
  agentId: uuid('agent_id').notNull().references(() => agentIdentities.id),
  principalKeyId: uuid('principal_key_id').notNull().references(() => principalKeys.id),
  document: jsonb('document').notNull(),
  chainId: uuid('chain_id').notNull(),
  supersedesId: uuid('supersedes_id').unique().references((): AnyPgColumn => mandates.id),
  expiresAt: at('expires_at').notNull(),
  revokedAt: at('revoked_at'),
  createdAt: createdAt(),
});

export const creditBalances = pgTable('credit_balances', {
  orgId: orgId(),
  currency: text('currency').notNull(),
  limitMicros: micros('limit_micros'),
  availableMicros: micros('available_micros'),
  heldMicros: micros('held_micros'),
  receivableMicros: micros('receivable_micros'),
  createdAt: createdAt(),
}, (t) => [
  primaryKey({ columns: [t.orgId, t.currency] }),
  check('balances_currency', sql`${t.currency} = 'USD'`),
  check('balances_invariant', sql`${t.limitMicros} = ${t.availableMicros} + ${t.heldMicros} + ${t.receivableMicros}`),
  check('balances_non_negative', sql`${t.limitMicros} >= 0 and ${t.heldMicros} >= 0`),
]);

export const ledgerAccounts = pgTable('ledger_accounts', {
  id: id(),
  orgId: orgId(),
  accountType: text('account_type', {
    enum: ['CREDIT_LINE_LIMIT', 'AVAILABLE_CREDIT', 'PENDING_AUTH_HOLDS', 'SETTLED_RECEIVABLES'],
  }).notNull(),
  currency: text('currency').notNull(),
  createdAt: createdAt(),
}, (t) => [unique().on(t.orgId, t.accountType, t.currency), check('accounts_currency', sql`${t.currency} = 'USD'`)]);

export const ledgerTransactions = pgTable('ledger_transactions', {
  id: id(),
  orgId: orgId(),
  idempotencyKey: text('idempotency_key').notNull(),
  requestHash: text('request_hash').notNull(),
  type: text('type').notNull(),
  status: text('status', { enum: ['POSTED', 'REJECTED'] }).notNull(),
  amountMicros: micros('amount_micros'),
  mandateId: uuid('mandate_id').references(() => mandates.id),
  holdId: uuid('hold_id'),
  externalRef: text('external_ref'),
  cardRef: text('card_ref'),
  approvalRef: text('approval_ref'),
  reasons: text('reasons').array().notNull().default(sql`'{}'::text[]`),
  flags: text('flags').array().notNull().default(sql`'{}'::text[]`),
  spendAt: at('spend_at').notNull(),
  dbTxid: xid8('db_txid').notNull().default(sql`pg_current_xact_id()`),
  createdAt: createdAt(),
}, (t) => [
  unique().on(t.orgId, t.idempotencyKey),
  uniqueIndex('ledger_tx_external_ref').on(t.orgId, t.type, t.externalRef).where(sql`${t.externalRef} is not null`),
  check('ledger_tx_status', sql`${t.status} in ('POSTED','REJECTED')`),
  index('ledger_tx_mandate_spend').on(t.mandateId, t.spendAt),
  index('ledger_tx_hold').on(t.holdId),
  index('ledger_tx_org_spend').on(t.orgId, t.spendAt),
  index('ledger_tx_org_time').on(t.orgId, t.createdAt, t.id),
]);

export const ledgerEntries = pgTable('ledger_entries', {
  id: id(),
  ledgerTxId: uuid('ledger_tx_id').notNull().references(() => ledgerTransactions.id),
  accountId: uuid('account_id').notNull().references(() => ledgerAccounts.id),
  direction: text('direction', { enum: ['DEBIT', 'CREDIT'] }).notNull(),
  amountMicros: micros('amount_micros'),
  createdAt: createdAt(),
}, (t) => [
  check('entry_direction', sql`${t.direction} in ('DEBIT','CREDIT')`),
  check('entry_positive', sql`${t.amountMicros} > 0`),
  index('ledger_entries_account').on(t.accountId),
  index('ledger_entries_tx').on(t.ledgerTxId),
]);

export const holds = pgTable('holds', {
  id: id(),
  orgId: orgId(),
  mandateId: uuid('mandate_id').notNull().references(() => mandates.id),
  amountMicros: micros('amount_micros'),
  capturedMicros: micros('captured_micros').default(sql`0`),
  releasedMicros: micros('released_micros').default(sql`0`),
  overCapturedMicros: micros('over_captured_micros').default(sql`0`),
  status: text('status', { enum: ['OPEN', 'CLOSED'] }).notNull().default('OPEN'),
  clearanceId: uuid('clearance_id'),
  createdAt: createdAt(),
}, (t) => [
  check('hold_amounts', sql`${t.amountMicros} > 0 and ${t.capturedMicros} >= 0 and ${t.releasedMicros} >= 0 and ${t.overCapturedMicros} >= 0`),
  check('hold_remaining', sql`${t.capturedMicros} + ${t.releasedMicros} <= ${t.amountMicros}`),
  check('hold_status', sql`${t.status} in ('OPEN','CLOSED')`),
  index('holds_mandate_created').on(t.mandateId, t.createdAt),
  uniqueIndex('holds_clearance').on(t.clearanceId).where(sql`${t.clearanceId} is not null`),
]);

export const intentClearances = pgTable('intent_clearances', {
  id: id(),
  orgId: orgId(),
  agentId: uuid('agent_id').notNull().references(() => agentIdentities.id),
  // Not a foreign key: a request naming someone else's or no mandate is still recorded as denied.
  mandateId: uuid('mandate_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  requestHash: text('request_hash').notNull(),
  request: jsonb('request').notNull(),
  merchantNameNormalized: text('merchant_name_normalized').notNull(),
  requestedMicros: micros('requested_micros'),
  maxMicros: micros('max_micros'),
  mcc: text('mcc').notNull(),
  currency: text('currency').notNull(),
  firstTimeMerchant: boolean('first_time_merchant').notNull(),
  verdict: jsonb('verdict'),
  reasons: text('reasons').array().notNull().default(sql`'{}'::text[]`),
  status: text('status', {
    enum: ['PROCESSING', 'DENIED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'EXPIRED'],
  }).notNull(),
  decisionSignature: text('decision_signature'),
  traceId: text('trace_id').notNull(),
  expiresAt: at('expires_at'),
  createdAt: createdAt(),
}, (t) => [
  unique().on(t.orgId, t.agentId, t.idempotencyKey),
  index('clearances_org_time').on(t.orgId, t.createdAt),
  index('clearances_merchant').on(t.orgId, t.merchantNameNormalized),
  // The sweep looks for these every run; there are only ever a few.
  index('clearances_processing').on(t.createdAt).where(sql`${t.status} = 'PROCESSING'`),
  check('clearance_status', sql`${t.status} in ('PROCESSING','DENIED','PENDING_APPROVAL','APPROVED','REJECTED','EXPIRED')`),
  check('clearance_currency', sql`${t.currency} = 'USD'`),
]);

export const virtualCards = pgTable('virtual_cards', {
  id: id(),
  orgId: orgId(),
  clearanceId: uuid('clearance_id').notNull().unique().references(() => intentClearances.id),
  mandateId: uuid('mandate_id').notNull().references(() => mandates.id),
  issuerProvider: text('issuer_provider').notNull(),
  token: text('token').notNull().unique(),
  cardType: text('card_type', { enum: ['SINGLE_USE'] }).notNull(),
  status: text('status', { enum: ['ACTIVE', 'USED'] }).notNull(),
  createdAt: createdAt(),
});

export const cardTransactions = pgTable('card_transactions', {
  id: id(),
  orgId: orgId(),
  cardId: uuid('card_id').notNull().references(() => virtualCards.id),
  clearanceId: uuid('clearance_id').notNull().references(() => intentClearances.id),
  issuerProvider: text('issuer_provider').notNull(),
  issuerTxId: text('issuer_tx_id').notNull(),
  state: text('state', { enum: ['PENDING', 'AUTHORIZED', 'DECLINED'] }).notNull(),
  fingerprint: text('fingerprint').notNull(),
  mcc: text('mcc').notNull(),
  merchantDescriptor: text('merchant_descriptor').notNull(),
  amountMicros: micros('amount_micros'),
  reasons: text('reasons').array().notNull().default(sql`'{}'::text[]`),
  holdId: uuid('hold_id'),
  payload: jsonb('payload').notNull(),
  createdAt: createdAt(),
}, (t) => [
  unique().on(t.issuerProvider, t.issuerTxId),
  index('card_tx_org_time').on(t.orgId, t.createdAt),
  index('card_tx_clearance').on(t.clearanceId),
  check('card_tx_state', sql`${t.state} in ('PENDING','AUTHORIZED','DECLINED')`),
]);

/** A charge refused before it had a card transaction: kept apart so statements and settlement never read it. */
export const authorizationRefusals = pgTable('authorization_refusals', {
  id: id(),
  orgId: orgId(),
  cardId: uuid('card_id').notNull().references(() => virtualCards.id),
  clearanceId: uuid('clearance_id').notNull().references(() => intentClearances.id),
  issuerProvider: text('issuer_provider').notNull(),
  issuerTxId: text('issuer_tx_id').notNull(),
  reasons: text('reasons').array().notNull(),
  amountMicros: micros('amount_micros'),
  createdAt: createdAt(),
}, (t) => [
  unique().on(t.issuerProvider, t.issuerTxId), index().on(t.clearanceId), index('refusals_org_time').on(t.orgId, t.createdAt),
]);

export const cardEvents = pgTable('card_events', {
  id: id(),
  provider: text('provider').notNull(),
  eventId: text('event_id').notNull(),
  type: text('type').notNull(),
  fingerprint: text('fingerprint').notNull(),
  orgId: uuid('org_id').references(() => organizations.id),
  authorizationId: text('authorization_id'),
  amountMicros: bigint('amount_micros', { mode: 'bigint' }),
  /** Empty while the event is being posted. */
  outcome: text('outcome', { enum: ['POSTED', 'NOOP', 'UNMATCHED'] }),
  flags: text('flags').array().notNull().default(sql`'{}'::text[]`),
  ledgerTxId: uuid('ledger_tx_id'),
  payload: jsonb('payload').notNull(),
  createdAt: createdAt(),
}, (t) => [
  unique().on(t.provider, t.eventId),
  index('card_events_org_time').on(t.orgId, t.createdAt),
  // The console finds a card's events by the token in them, which no column holds.
  index('card_events_card').on(sql`(${t.payload} ->> 'card_token')`),
  index('card_events_unposted').on(t.createdAt).where(sql`${t.outcome} is null`),
  check('card_event_type', sql`${t.type} in ('capture','reversal','refund')`),
  check('card_event_outcome', sql`${t.outcome} in ('POSTED','NOOP','UNMATCHED')`),
]);

export const payments = pgTable('payments', {
  id: id(),
  orgId: orgId(),
  agentId: uuid('agent_id').notNull().references(() => agentIdentities.id),
  // Not a foreign key: a request naming someone else's or no mandate is still recorded as refused.
  mandateId: uuid('mandate_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  requestHash: text('request_hash').notNull(),
  network: text('network').notNull(),
  asset: text('asset').notNull(),
  payer: text('payer').notNull(),
  payTo: text('pay_to').notNull(),
  amountMicros: micros('amount_micros'),
  nonce: text('nonce').notNull(),
  validBefore: at('valid_before').notNull(),
  holdId: uuid('hold_id'),
  state: text('state', { enum: ['RECEIVED', 'REFUSED', 'SIGNED', 'PAID', 'FREED'] }).notNull(),
  reasons: text('reasons').array().notNull().default(sql`'{}'::text[]`),
  /** The signed payment header. Whoever holds it can collect the money: never log it. */
  header: text('header'),
  createdAt: createdAt(),
}, (t) => [
  unique().on(t.orgId, t.agentId, t.idempotencyKey),
  check('payment_state', sql`${t.state} in ('RECEIVED','REFUSED','SIGNED','PAID','FREED')`),
  check('payment_signed_reserved', sql`${t.state} not in ('SIGNED','PAID') or (${t.holdId} is not null and ${t.header} is not null)`),
  check('payment_header_state', sql`${t.header} is null or ${t.state} in ('SIGNED','PAID','FREED')`),
  index('payments_open').on(t.state).where(sql`${t.state} in ('RECEIVED','SIGNED')`),
  index('payments_payee').on(t.orgId, t.payTo),
  index('payments_hold').on(t.holdId),
  index('payments_org_time').on(t.orgId, t.createdAt),
]);

/** The simulated blockchain: which authorization nonces have been spent. */
export const chainUses = pgTable('simulated_chain_uses', {
  network: text('network').notNull(),
  asset: text('asset').notNull(),
  payer: text('payer').notNull(),
  nonce: text('nonce').notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.network, t.asset, t.payer, t.nonce] })]);

/** A monthly bill. Never changes once issued. */
export const statements = pgTable('statements', {
  id: id(),
  orgId: orgId(),
  month: text('month').notNull(),
  periodEnd: at('period_end').notNull(),
  openingMicros: micros('opening_micros'),
  closingMicros: micros('closing_micros'),
  amountDueMicros: micros('amount_due_micros'),
  dueAt: at('due_at').notNull(),
  issuedAt: at('issued_at').notNull().defaultNow(),
  dbTxid: xid8('db_txid').notNull().default(sql`pg_current_xact_id()`),
}, (t) => [
  unique().on(t.orgId, t.month),
  check('statement_month', sql`${t.month} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
]);

export const statementLines = pgTable('statement_lines', {
  id: id(),
  statementId: uuid('statement_id').notNull().references(() => statements.id),
  orgId: orgId(),
  ledgerTxId: uuid('ledger_tx_id').notNull().unique().references(() => ledgerTransactions.id),
  at: at('at').notNull(),
  kind: text('kind', { enum: ['CARD', 'X402', 'REFUND', 'REPAYMENT', 'OTHER'] }).notNull(),
  /** Signed effect on what is owed. */
  amountMicros: micros('amount_micros'),
  description: text('description').notNull(),
}, (t) => [
  check('statement_line_kind', sql`${t.kind} in ('CARD','X402','REFUND','REPAYMENT','OTHER')`),
  index('statement_lines_page').on(t.statementId, t.at, t.id),
  // Status reads only what counts toward payment.
  index('statement_lines_credits').on(t.statementId).where(sql`${t.amountMicros} < 0`),
]);

/** Each bank reference, once across all organizations. */
export const bankPayments = pgTable('bank_payments', {
  paymentRef: text('payment_ref').primaryKey(),
  orgId: orgId(),
  amountMicros: micros('amount_micros'),
  createdAt: createdAt(),
  /** When it reached the ledger. Empty for one claimed and not yet posted. */
  postedAt: timestamp('posted_at', { withTimezone: true }),
}, (t) => [index('bank_payments_unposted').on(t.createdAt).where(sql`${t.postedAt} is null`)]);

/**
 * How long a decision took, written after it was answered and dropped if there is no room. No foreign
 * keys: writing one must never wait on, or lock, a row the card path is using.
 */
export const decisionTimings = pgTable('decision_timings', {
  id: id(),
  orgId: uuid('org_id').notNull(),
  kind: text('kind', { enum: ['CLEARANCE', 'AUTHORIZATION'] }).notNull(),
  /** The clearance id, or the issuer's transaction id. */
  ref: text('ref').notNull(),
  clearanceId: uuid('clearance_id').notNull(),
  outcome: text('outcome', { enum: ['ANSWERED', 'TIMED_OUT'] }).notNull(),
  ms: integer('ms').notNull(),
  createdAt: createdAt(),
}, (t) => [
  unique().on(t.kind, t.ref),
  index('timings_org_time').on(t.orgId, t.createdAt),
  index('timings_clearance').on(t.clearanceId),
  check('timing_kind', sql`${t.kind} in ('CLEARANCE','AUTHORIZATION')`),
  check('timing_outcome', sql`${t.outcome} in ('ANSWERED','TIMED_OUT')`),
]);
