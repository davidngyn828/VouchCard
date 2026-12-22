import { sql } from 'drizzle-orm';
import {
  bigint, check, customType, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid, type AnyPgColumn,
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

export const agentIdentities = pgTable('agent_identities', {
  id: id(),
  orgId: orgId(),
  did: text('did').notNull(),
  name: text('name').notNull(),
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
  check('balances_non_negative', sql`${t.limitMicros} >= 0 and ${t.heldMicros} >= 0 and ${t.receivableMicros} >= 0`),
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
  createdAt: createdAt(),
}, (t) => [
  check('hold_amounts', sql`${t.amountMicros} > 0 and ${t.capturedMicros} >= 0 and ${t.releasedMicros} >= 0 and ${t.overCapturedMicros} >= 0`),
  check('hold_remaining', sql`${t.capturedMicros} + ${t.releasedMicros} <= ${t.amountMicros}`),
  check('hold_status', sql`${t.status} in ('OPEN','CLOSED')`),
]);
