# Phase 3 part 3: Statements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One fixed monthly bill per organization, shown as due, paid or overdue as bank repayments arrive.

**Architecture:** A new `packages/statements` issues statements from ledger entries and works out their status on read. `apps/billing-service` serves them and takes the simulated bank's webhook. A daily Temporal job issues what is missing.

**Tech Stack:** TypeScript, Drizzle, PostgreSQL, Fastify, Temporal, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase3c-statements-design.md`

## Global Constraints

- Never `git commit`, `push`, create or switch branches. Each task ends with a commit message to report instead.
- Money is `bigint` micro-dollars; decimal strings in JSON; no floating point. limit = available + holds + receivables.
- Do not edit existing migrations (0000–0010). New tables need their own grants to `vouch_app`.
- Tests use real PostgreSQL. No database mocks.
- Never log an error message, body, signature or secret; use `safeError`.
- Months are UTC calendar months. A transaction's time is `ledger_transactions.spend_at`.
- Amount due = closing rounded down to 10_000 micros, or 0 if closing ≤ 0.
- Due = end of day (23:59:59.999 UTC) of the later of the 15th of the following month and issue + 14 days.

## Review Focus

1. A charge at exactly 00:00:00.000 on the 1st belongs to the new month. (Task 2)
2. A repayment made after month end but before the statement is issued counts toward it. (Task 2)
3. A balance under one cent: nothing due, shown paid, carried forward. (Task 2)
4. The bank redelivering a reference with another amount or organization: 409, nothing posted. (Task 3)
5. One organization failing to issue does not stop the others. (Task 4)

---

### Task 1: Accept overpayment; statement tables

**Files:**
- Modify: `apps/ledger-service/src/settlement.ts`, `apps/ledger-service/test/{settlement,stress}.test.ts`, `packages/db/src/schema.ts`, `packages/db/test/invariants.test.ts`
- Create: `packages/db/drizzle/0011_statements.sql` (generated), `0012_statement_guards.sql` (custom)

**Interfaces — Produces:**
- `repayBalance` no longer refuses an amount above what is owed; receivable goes negative.
- `statements`: `id, orgId, month text ('YYYY-MM'), periodEnd, openingMicros, closingMicros, amountDueMicros, dueAt, issuedAt, dbTxid`; unique `(orgId, month)`.
- `statementLines` (`statement_lines`): `id, statementId, orgId, ledgerTxId (unique), at, kind ('CARD'|'X402'|'REFUND'|'REPAYMENT'|'OTHER'), amountMicros (signed effect on what is owed), description`.
- `bankPayments` (`bank_payments`): `paymentRef` (primary key), `orgId, amountMicros, createdAt`.
- App role: select and insert only on all three. A line can be inserted only in the database transaction that inserted its statement (same technique as `ledger_entry_same_tx` in 0001).

- [ ] **Step 1: Write failing tests**
```ts
// settlement: replace 'overpayment is refused'
test('a repayment above what is owed leaves a credit balance', ...)   // receivable < 0n, reconciles
// invariants
test('one statement per organization and month', ...)
test('a line cannot be added to a statement issued earlier', ...)
test('a ledger transaction is on one line only', ...)
test('the app role cannot update or delete statements, lines or bank payments', ...)
```
`stress.test.ts`: any expectation that concurrent over-repayment is rejected becomes an assertion that all post and the books reconcile.
- [ ] **Step 2:** `pnpm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement**, then `pnpm --filter @vouchcard/db generate`.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: statement tables; accept overpayment`

### Task 2: Issuing and status

**Files:**
- Create: `packages/statements/{package.json,tsconfig.json,vitest.config.ts,src/{index.ts,issue.ts,describe.ts,status.ts},test/{global-setup.ts,helpers.ts,issue.test.ts,status.test.ts}}`

**Interfaces — Produces:**
```ts
issueStatements(db, now: Date): Promise<{ issued: number; failed: number }>;   // every org with a credit line
issueOrgStatements(db, orgId: string, now: Date): Promise<number>;             // missing months, oldest first
type Status = { status: 'DUE' | 'PAID' | 'OVERDUE'; paidAt: Date | null };
statementStatus(db, statement: typeof statements.$inferSelect, now: Date): Promise<Status>;
```

**Issuing** one month, in one database transaction: lock the `credit_balances` row `for update` (every ledger writer takes it, so nothing dated earlier is still in flight); do nothing if this or a later month exists; lines = ledger transactions of the org with a non-zero net entry on `SETTLED_RECEIVABLES` (credit minus debit), `spend_at < periodEnd`, on no statement line; opening = previous closing or 0; closing = opening + lines. Skip if there are no lines and closing is 0. Months run from the previous statement's next month (else the month of the first such transaction) while `periodEnd <= now`.

**Kind and description** (fixed at issue):
| Ledger transaction | Kind | Description |
|---|---|---|
| capture, `external_ref` `x402:{paymentId}` | `X402` | the payment's `pay_to` |
| capture or force-post, `external_ref` `event:{provider}:{eventId}` | `CARD` | merchant |
| refund, same form of ref | `REFUND` | merchant |
| repayment | `REPAYMENT` | the reference |
| anything else | `OTHER` | `external_ref` or `''` |

Merchant: `card_events (provider, eventId)` → `payload.card_token` → `virtual_cards` → the card's non-empty `merchant_descriptor` in `card_transactions`, else the clearance's `merchantNameNormalized`, else `external_ref`. A card token never appears in a description.

**Status:** amount due 0 → `PAID`, `paidAt` null. Otherwise sum, in `spend_at` order, the org's reductions of what is owed that are on no line of this or an earlier statement; `paidAt` is the time the sum reaches amount due. Unpaid: `OVERDUE` if `now > dueAt`, else `DUE`.

- [ ] **Step 1: Write failing tests** (date ledger operations with `createLedger({db, now})`; after each issue assert last closing + unbilled = ledger receivable)
```ts
test('a month of charges, refunds and repayments: lines, opening, closing', ...)
test('midnight on the 1st belongs to the new month', ...)
test('a late-recorded charge goes on the next statement, once', ...)
test('missed months are issued in order; a month with nothing owed and no lines is skipped', ...)
test('running twice, and 10 at once, issues each month once', ...)
test('amount due drops the fraction of a cent, which carries', ...)       // 1_004_000 → 1_000_000
test('under a cent: nothing due, PAID, carried', ...)
test('due on the 15th, or 14 days after a late issue', ...)
test('card and x402 lines name the merchant and the paid address, never a token', ...)
test('DUE, partly paid, PAID with its time, OVERDUE, paid late', ...)
test('a repayment between month end and issue counts', ...)
test('a refund counts toward payment', ...)
```
- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: issue monthly statements and work out their status`

### Task 3: Billing service

**Files:**
- Create: `apps/billing-service/{package.json,tsconfig.json,vitest.config.ts,src/{app.ts,repay.ts,read.ts,server.ts},test/{global-setup.ts,helpers.ts,repay.test.ts,read.test.ts}}`
- Modify: `packages/rail-adapters/src/index.ts` (export `verifyWebhook`)

**Interfaces — Consumes:** Tasks 1–2; `authenticate`, `HttpError` from `@vouchcard/request-auth`.
**Produces:** `buildApp({db, ledger, bankSecret, now?})`; port 4005; env `DATABASE_URL`, `BANK_WEBHOOK_SECRET`.

- `POST /webhooks/bank/repayments`, signed as the issuer's webhooks (`x-timestamp`, `x-signature`), body strictly `{payment_ref: /^[A-Za-z0-9_-]{1,64}$/ and no card number, org_id: uuid, amount_cents: int 1…100_000_000_000}`. Unknown organization 404; else claim the row in `bank_payments` (another org or amount → 409), then `repayBalance` with `idempotencyKey` and `paymentRef` `bank:{payment_ref}`. 200 `{status: 'POSTED'}`; 401; 400; 503 on any other failure.
- `GET /v1/statements` → `{statements: [...]}`, newest first. `GET /v1/statements/:id?page=1` → `{statement, totals: by kind, x402BySeller, lines, nextPage?}`, 100 lines a page. Principal only; agents 401; another org's or unknown id 404. Each statement carries `status` and `paidAt`; money as decimal strings.

- [ ] **Step 1: Write failing tests**
```ts
test('a repayment posts once however often it is delivered', ...)      // including 10 at once
test.each([...])('%s posts nothing', ...)   // bad signature, stale timestamp, bad body, unknown org
test('the same reference with another amount or organization is 409', ...)
test('a failure after the claim is retried to success', ...)
test('a principal lists and reads statements with totals and pages', ...)
test('agents are refused; another organization gets 404', ...)
```
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: billing service`

### Task 4: Daily job and docs

**Files:**
- Modify: `temporal/workflows/src/{activities.ts,workflows.ts,schedule.ts}`, `package.json`, `.env.example`, `README.md`, `CLAUDE.md`
- Test: `temporal/workflows/test/statements.test.ts`

**Interfaces — Produces:** activity `runStatements()` → `issueStatements(db, now)`; `statementsWorkflow`; schedule `vouch-statements`, every `1 day`, overlap `SKIP`.

- [ ] **Step 1: Write failing tests**
```ts
test('the workflow issues statements and its schedule is created once', ...)
test('one organization failing does not stop the others', ...)   // a db that throws inside one org's transaction; failed ≥ 1
```
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Document** the endpoints, `BANK_WEBHOOK_SECRET`, the simulated bank, that overdue has no consequence, and add `apps/billing-service` and `packages/statements` to `CLAUDE.md`.
- [ ] **Step 6: Commit message:** `feat: daily statements job and docs`
