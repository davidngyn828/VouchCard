# Phase 3 part 1: Card Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Carry every approved charge to its end: captured, reversed, refunded or expired.

**Architecture:** A new `packages/rail-adapters` defines the issuer interface and the simulated issuer. A new `apps/settlement-service` applies signed settlement events to the ledger. A Temporal schedule in `temporal/workflows` sweeps stale holds.

**Tech Stack:** TypeScript, Fastify, Drizzle, PostgreSQL, Temporal TypeScript SDK 1.28, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase3a-card-lifecycle-design.md`

## Global Constraints

- Never `git commit`, `push`, create or switch branches. Each task ends with a commit message to report instead.
- Money is `bigint` micro-dollars; decimal strings in JSON; USD only; 1 cent = 10_000 micros.
- limit = available + holds + receivables.
- Do not edit migrations 0000–0004. New tables need their own grants to `vouch_app`, column-level for updates.
- Tests use real PostgreSQL (and Redis where used). No database mocks.
- Never log an error message or a payload; use `safeError` from `@vouchcard/unlock-store`.
- Identifiers from the issuer match `/^[A-Za-z0-9_-]{1,64}$/` and fail `containsCardNumber`.
- Hold expiry 7 days; stale authorization 5 minutes; sweep every 15 minutes.

## Review Focus

1. A capture, final or not, delivered twice or concurrently: posts once. (Task 3)
2. A settlement closes a charge while the card webhook is compensating it: the webhook still answers, without an error about a closed hold. (Task 2)
3. A capture or reversal naming another card's authorization: that authorization is not touched. (Task 4)
4. After an early capture or reversal, a new transaction ID on the same card: declined. (Task 4)
5. The sweep reaching a partly captured hold: releases only the remainder, and leaves a young one alone. (Task 5)

---

### Task 1: Ledger refunds, partial release, schema

**Files:**
- Modify: `apps/ledger-service/src/{settlement.ts,errors.ts}`, `packages/db/src/schema.ts`
- Create: `packages/db/drizzle/0005_card_events.sql` (generated), `0006_card_event_grants.sql` (custom)
- Test: `apps/ledger-service/test/lifecycle.test.ts`, `packages/db/test/invariants.test.ts`

**Interfaces — Produces:**
- `ledger.refund({orgId, idempotencyKey, amount, refundRef}): Promise<OpResult>`, transaction type `REFUND`, receivables → available, never refused.
- `ledger.releaseHold({orgId, idempotencyKey, holdId, amount?})`: releases `min(amount, remaining)`; the hold closes only when nothing remains.
- `class HoldClosedError extends InvalidRequestError`, thrown by `releaseHold` on a closed hold.
- Table `cardEvents`: `provider`, `eventId` (unique together), `type`, `fingerprint`, `orgId?`, `authorizationId?`, `amountMicros?` (nullable), `outcome?` (`POSTED|NOOP|UNMATCHED`), `flags text[]`, `ledgerTxId?`, `payload jsonb`, `createdAt`.
- `balances_non_negative` becomes `limit >= 0 and held >= 0`.

- [ ] **Step 1: Write failing tests**
```ts
test('a refund above what is owed leaves a credit balance', ...)   // owe 100, refund 150 -> receivable -50, available = limit + 50
test('a refund does not restore the daily budget', ...)            // spend to the daily limit, refund, next hold REJECTED
test('the same refund reference posts once', ...)
test('a partial release keeps the hold open', ...)                 // hold 100, release 30 -> held 70, OPEN
test('releasing more than remains releases what remains', ...)     // -> CLOSED
test('releasing a closed hold throws HoldClosedError', ...)
// invariants: app role can insert card_events and update only outcome, flags, org_id, ledger_tx_id; negative held still rejected
```
- [ ] **Step 2:** `pnpm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Omit `amount` from the release hash when undefined, so earlier idempotency hashes are unchanged. Change the check in `schema.ts`, then `pnpm --filter @vouchcard/db generate`.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: ledger refunds, partial release and card event table`

### Task 2: Issuer interface and card path changes

**Files:**
- Create: `packages/rail-adapters/{package.json,tsconfig.json,src/{types.ts,hmac.ts,simulated.ts,index.ts},test/simulated.test.ts}`
- Modify: `apps/jit-auth-engine/src/{app.ts,authorize.ts,server.ts}`, its tests' imports
- Delete: `apps/jit-auth-engine/src/{payload.ts,hmac.ts}` (moved)
- Test: `apps/jit-auth-engine/test/lifecycle.test.ts`

**Interfaces — Produces:**
```ts
type Authorization = { transactionId; cardToken; amountMicros: bigint; currency: 'USD'; descriptor; mcc; raw: object };
type SettlementEvent = { eventId; type: 'capture'|'reversal'|'refund'; cardToken; amountMicros?: bigint; authorizationId?: string; final: boolean; raw: object };
type IssuerAdapter = {
  provider: string;
  verify(headers: Record<string, unknown>, rawBody: string, secret: string, now: Date): boolean;
  parseAuthorization(body: unknown): Authorization | undefined;
  parseEvent(body: unknown): SettlementEvent | undefined;
};
export const simulatedIssuer: IssuerAdapter;           // provider 'simulated'
export const signWebhook: (secret, timestamp, rawBody) => string;
```
Event wire format (strict): `{type, event_id, card_token, amount_cents?, authorization_id?, final?}`. `amount_cents` is required except for `reversal`; `authorization_id` except for `refund`; `final` only on `capture`, default true. The authorization format is today's, unchanged; its fingerprint and stored payload stay `raw`.

- [ ] **Step 1: Write failing tests**
```ts
// rail-adapters
test.each([...])('refuses %s', ...)   // missing amount on capture, final on refund, extra field, card number as event_id
test('a reversal may omit the amount', ...)
// jit-auth-engine
test('a card that is not ACTIVE is declined', ...)                 // CARD_CLOSED, no hold
test('compensation succeeds when the hold is already closed', ...) // close the hold, then retry a PENDING row -> DECLINED with the row's reason
```
- [ ] **Step 2:** `pnpm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** `authorize` reads the card's status after the unlock checks and before the claim. `releaseHold` in `authorize.ts` ignores `HoldClosedError`.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: all PASS, including every Phase 2 webhook and latency test.
- [ ] **Step 5: Commit message:** `refactor: move the simulated issuer into rail-adapters`

### Task 3: Settlement service and captures

**Files:**
- Create: `apps/settlement-service/{package.json,tsconfig.json,vitest.config.ts,src/{app.ts,record.ts,apply.ts,server.ts},test/{global-setup.ts,helpers.ts,capture.test.ts}}`

**Interfaces — Consumes:** Tasks 1 and 2. **Produces:**
- `buildApp({db, ledger, adapter, secret, now?}): FastifyInstance` with `POST /webhooks/issuer/events`: 200 `{outcome, flags}`; 401 signature; 400 invalid; 409 same event ID, different content; 503 any failure.
- `applyEvent(deps, event): Promise<{outcome, flags, orgId?, ledgerTxId?}>`
- Server port 4003.

Order: insert the `card_events` row (no outcome) before posting; an existing row with another fingerprint is 409; with an outcome, return it; without one, process again. Ledger idempotency key and settlement reference: `event:{provider}:{eventId}`; if `findOperation` already has the key, only record the outcome. Organization, mandate and `cardRef` come from `virtual_cards` by token.

- [ ] **Step 1: Write failing tests** (each also checks balances equal entry totals). `helpers.ts` builds a cleared card and drives a real authorization through `jit-auth-engine`'s `authorize`.
```ts
test('a capture moves the hold to receivables', ...)
test('a partial capture then a final capture releases the rest', ...)
test('over-capture draws from available and is flagged', ...)
test('a capture after release is posted from available', ...)
test('a redelivery returns the first answer', ...)
test.each([true, false])('20 concurrent copies post once (final=%s)', ...)
test('the same event id with another amount is 409', ...)
test('a ledger failure is 503 and the redelivery posts once', ...)
test('a crash after posting records the outcome without posting again', ...)
```
- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3: Implement** capture for an `AUTHORIZED` row through `ledger.captureHold` on `row.holdId`.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: settlement service with captures`

### Task 4: Reversals, refunds and out-of-order events

**Files:**
- Create: `apps/settlement-service/src/close.ts`, `test/{reversal.test.ts,early.test.ts}`
- Modify: `apps/settlement-service/src/apply.ts`

**Interfaces — Produces:** `closeAuthorization(db, card, provider, authorizationId): Promise<Row | 'OTHER_CARD'>`: a `PENDING` row becomes `DECLINED`; a missing row is inserted as `DECLINED` (`reasons ['CLOSED_BY_SETTLEMENT']`, on conflict re-read); in both cases the virtual card becomes `USED`. An `AUTHORIZED` row is returned untouched.

Capture: `OTHER_CARD`, `DECLINED` or no hold → `forcePost` (flag from the ledger), except that a row just closed whose hold exists (`findOperation('auth:{provider}:{txId}')`) is captured from that hold. Reversal: `releaseHold` on the hold, with the amount only for an `AUTHORIZED` row; closed or no hold → `NOOP`. Unknown card token → `UNMATCHED`, nothing posted.

- [ ] **Step 1: Write failing tests**
```ts
test('a full reversal frees the hold; a partial one frees part', ...)
test('a reversal after capture is a NOOP', ...)
test.each(['with a hold', 'without a hold'])('a capture while PENDING (%s) posts once and declines the row', ...)
test('a capture before the authorization is force-posted and the authorization is then declined', ...)
test('a capture racing its authorization counts once', ...)        // 20 rounds; held + receivable == captured
test('a reversal before the authorization declines it', ...)
test('after an early event a new transaction id is declined', ...) // CARD_CLOSED
test('another card authorization id is not touched', ...)
test('a capture on a declined authorization is force-posted', ...)
test('refund posts below and above what is owed', ...)
test('an unknown card is UNMATCHED', ...)
```
- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3: Implement.** Daily spend after each early-event case must equal the captured amount once.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: reversals, refunds and out-of-order settlement`

### Task 5: The sweep

**Files:**
- Create: `temporal/workflows/{package.json,tsconfig.json,vitest.config.ts,src/sweep.ts,test/{global-setup.ts,sweep.test.ts}}`
- Modify: `pnpm-workspace.yaml` (add `temporal/*`)

**Interfaces — Produces:** `sweep({db, ledger, now?}): Promise<{declined: number; orphaned: number; expired: number; failed: number}>`

In order: (1) `PENDING` rows older than 5 minutes → `DECLINED ['INTERRUPTED']`; (2) release `OPEN` holds older than 5 minutes with nothing captured whose clearance has a `DECLINED` authorization and none `PENDING` or `AUTHORIZED`, key `orphan:{holdId}`; (3) release `OPEN` holds older than 7 days, key `expire:{holdId}`. `HoldClosedError` is skipped silently; any other failure is counted and logged with `safeError`, and the loop continues.

- [ ] **Step 1: Write failing tests** (age is set by passing a later `now`)
```ts
test('expires only holds older than seven days', ...)
test('releases only the remainder of a partly captured hold', ...)
test('declines a stale PENDING authorization and frees its hold', ...)
test('frees a hold left on a declined authorization', ...)
test('running twice releases once', ...)
test('a capture racing the sweep posts once', ...)
test('one failing hold does not stop the rest', ...)
```
- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3: Implement.** The queries cross organizations; each release names its hold's organization.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: release stale holds`

### Task 6: Temporal schedule and docs

**Files:**
- Create: `temporal/workflows/src/{activities.ts,workflows.ts,worker.ts,schedule.ts}`, `test/workflow.test.ts`
- Modify: `docker-compose.yml`, `package.json` (`db:up` also starts `temporal`), `.env.example`, `README.md`, `CLAUDE.md`

**Interfaces — Produces:** workflow `sweepWorkflow(): Promise<SweepResult>` calling activity `runSweep`; `ensureSchedule(client)` creating schedule `vouch-sweep` every 15 minutes with overlap `SKIP`, treating "already exists" as success. Task queue `vouch-sweep`; env `TEMPORAL_ADDRESS`, default `127.0.0.1:7233`.

- [ ] **Step 1: Write failing tests** with `TestWorkflowEnvironment.createTimeSkipping()` (downloads a test server on first run) and a real `Worker`: `sweepWorkflow` expires an old hold; an activity that fails once is retried.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement.** Compose service `temporalio/temporal` running `server start-dev --ip 0.0.0.0`, published on `127.0.0.1:7233`. Add to `pnpm-workspace.yaml` `allowBuilds` whatever pnpm reports for the SDK.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS. With Docker up: `pnpm db:up`, start the worker, confirm the schedule runs once when triggered. If Docker is still down, report this as not verified.
- [ ] **Step 5: Document** the event format, the two new processes, credit balances from refunds, and mark the new paths in `CLAUDE.md`.
- [ ] **Step 6: Commit message:** `feat: Temporal sweep schedule and card lifecycle docs`
