# VouchCard Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A concurrency-safe, idempotent double-entry credit ledger whose spending is gated by signed mandates.

**Architecture:** `packages/mandate-dsl` is pure (schema, signing, evaluation). `packages/db` owns the PostgreSQL schema and database-enforced invariants. `apps/ledger-service` is an in-process module; every write locks the organization's `credit_balances` row, then checks idempotency, evaluates, posts entries and updates balances in one transaction.

**Tech Stack:** TypeScript (ESM, strict), pnpm workspaces, Turborepo, Drizzle ORM with `pg`, PostgreSQL 17 in Docker, Zod, `canonicalize` (RFC 8785), `node:crypto` Ed25519, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase1-design.md`

## Global Constraints

- **Never `git commit`, `push`, create or switch branches.** At each "Commit message" step, show the message to the user and carry on. End messages with `Co-Authored-By: Claude Sonnet 5.6 <noreply@anthropic.com>`.
- Money is `bigint` micro-dollars (1 USD = 1_000_000n); decimal strings in JSON; no floating point. Only `USD`.
- Invariant: limit = available + holds + receivables.
- Ledger tests use real PostgreSQL. No database mocks.
- Package names: `@vouchcard/db`, `@vouchcard/mandate-dsl`, `@vouchcard/ledger-service`. Each exports `src/index.ts` directly (no build step).
- Root scripts: `pnpm db:up`, `pnpm test` (`turbo run test --concurrency=1`), `pnpm typecheck`.
- Install dependencies with `pnpm add` (latest versions; the lockfile pins them).

## Review Focus

1. Malformed amounts in a mandate (`"1.5"`, `"-1"`, `"1e6"`, a JSON number) are refused, never coerced. Test in Task 2.
2. Spend near midnight UTC counts in the correct day and month. Test in Task 7.
3. Two replacements of one mandate registered at once: exactly one wins. Test in Task 6.
4. One idempotency key reused for a different operation is an error, while two organizations may use the same key. Tests in Tasks 5 and 7.
5. Another organization's hold ID cannot be captured or released. Test in Task 8.

---

### Task 1: Workspace, database container, money helpers, CLAUDE.md

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, `docker-compose.yml`, `.gitignore`, `.env.example`, `CLAUDE.md`
- Create: `packages/mandate-dsl/{package.json,tsconfig.json}`, `packages/mandate-dsl/src/{money.ts,index.ts}`
- Test: `packages/mandate-dsl/test/money.test.ts`

**Interfaces — Produces:** `type Micros = bigint`; `parseMicros(s: string): Micros` (throws `RangeError`); `formatMicros(m: Micros): string`; `MAX_MICROS = 10n ** 18n`.

- [ ] **Step 1: Scaffold the workspace.** Workspaces `apps/*`, `packages/*`. Compose service `postgres:17`, host port `54329`, db `vouchcard`, user `vouch_owner`, local-only password, `-c max_connections=300`, healthcheck. `.env.example` has `DATABASE_ADMIN_URL` (vouch_owner) and `DATABASE_URL` (vouch_app). `.gitignore`: `node_modules`, `.env`, `.turbo`, `coverage`.
- [ ] **Step 2: Write `CLAUDE.md`** with: the git rule; product in two sentences; stack and monorepo layout (all apps and packages, marking which exist); subsystems — signed mandates; two-phase intent-to-auth (LLM only in async pre-authorization, none in the card webhook, <100 ms internal); double-entry ledger; PAN/CVV never reaches agent context or logs, with enclave proxy and x402/MPP rails; dispute evidence package; phases 1–5; the money rule and invariant above.
- [ ] **Step 3: Write the failing test**

```ts
test('parses and formats micros', () => {
  expect(parseMicros('4000')).toBe(4000n);       // $0.004
  expect(formatMicros(1_000_000n)).toBe('1000000');
  for (const bad of ['1.5', '-1', '1e6', '', ' 1', '01', '1000000000000000001'])
    expect(() => parseMicros(bad)).toThrow(RangeError);
});
```

- [ ] **Step 4:** Run `pnpm test`. Expected: FAIL, `parseMicros` not found.
- [ ] **Step 5: Implement `money.ts`** (accept `^(0|[1-9]\d*)$` up to `MAX_MICROS`).
- [ ] **Step 6:** Run `pnpm test && pnpm typecheck && docker compose config -q`. Expected: all pass.
- [ ] **Step 7: Commit message:** `chore: scaffold monorepo with money helpers and CLAUDE.md`

### Task 2: Mandate schema and signing

**Files:** Create `packages/mandate-dsl/src/{schema.ts,signing.ts}`; Test `packages/mandate-dsl/test/{fixtures.ts,signing.test.ts}`

**Interfaces — Produces:**
- `mandateSchema` (`z.strictObject`), `type Mandate`: `version: 1`, `mandate_id: uuid`, `principal_id: uuid`, `agent_did: string` (starts `did:`), `supersedes?: uuid`, `max_per_tx`, `daily_limit`, `monthly_cap` (strings valid for `parseMicros`), `allowed_mccs?: string[]`, `blocked_mccs: string[]` (MCC = 4 digits), `allowed_currencies: ['USD']`, `allow_micro?: boolean` (absent = false), `expires_at: ISO datetime`, `semantic_objective: non-empty string`, `escalation: { amount_over?: string, first_time_merchant?: boolean }`. No Zod transforms or defaults, so the signed bytes equal the document.
- `type SignedMandate = { mandate: Mandate; signature: string /* base64 */ }`
- `generateKeyPair(): { publicKeyPem: string; privateKeyPem: string }`
- `signMandate(mandate: Mandate, privateKeyPem: string): SignedMandate` (parses first; throws on invalid)
- `verifyMandate(signed: unknown, publicKeyPem: string): boolean` (never throws)
- `SUGGESTED_BLOCKED_MCCS = ['7995','6010','6011','6051','4829']`
- Signed bytes: `"vouchcard:mandate:v1\n" + canonicalize(mandate)`

- [ ] **Step 1: Write fixtures and failing tests.** `fixtures.ts` exports `makeMandate(overrides?: Partial<Mandate>): Mandate` (max_per_tx $500, daily $1000, monthly $5000, expires 2027-12-31, fresh UUIDs, `agent_did: 'did:example:agent-1'`).

```ts
test('round trip verifies, independent of key order', () => {
  const s = signMandate(makeMandate(), keys.privateKeyPem);
  expect(verifyMandate(s, keys.publicKeyPem)).toBe(true);
  const reordered = { signature: s.signature,
    mandate: Object.fromEntries(Object.entries(s.mandate).reverse()) };
  expect(verifyMandate(reordered, keys.publicKeyPem)).toBe(true);
});
test('tampering and wrong key fail', () => {
  const s = signMandate(makeMandate(), keys.privateKeyPem);
  expect(verifyMandate({ ...s, mandate: { ...s.mandate, max_per_tx: '999000000000' } }, keys.publicKeyPem)).toBe(false);
  expect(verifyMandate(s, generateKeyPair().publicKeyPem)).toBe(false);
  expect(verifyMandate(null, keys.publicKeyPem)).toBe(false);
});
test.each(['1.5', '-1', '1e6', 100])('refuses amount %s', (bad) => {
  expect(mandateSchema.safeParse({ ...makeMandate(), max_per_tx: bad }).success).toBe(false);
});
test('refuses unknown fields', () => {
  expect(mandateSchema.safeParse({ ...makeMandate(), extra: 1 }).success).toBe(false);
});
```

- [ ] **Step 2:** Run `pnpm --filter @vouchcard/mandate-dsl test`. Expected: FAIL.
- [ ] **Step 3: Implement** `schema.ts` and `signing.ts`; export from `index.ts`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat(mandate-dsl): mandate schema with Ed25519 signing`

### Task 3: Mandate evaluation

**Files:** Create `packages/mandate-dsl/src/evaluate.ts`; Test `packages/mandate-dsl/test/evaluate.test.ts`

**Interfaces — Produces:**
```ts
type SpendContext = { now: Date; agentDid: string; amount: Micros; currency: string;
  channel: 'card' | 'micro'; mcc?: string; spentToday: Micros; spentThisMonth: Micros;
  revoked: boolean; firstTimeMerchant?: boolean };
type Reason = 'MALFORMED'|'BAD_SIGNATURE'|'REVOKED'|'EXPIRED'|'WRONG_AGENT'|'CURRENCY_NOT_ALLOWED'
  |'INVALID_AMOUNT'|'MCC_BLOCKED'|'MCC_NOT_ALLOWED'|'MCC_MISSING'|'MICRO_NOT_ALLOWED'
  |'OVER_PER_TX'|'OVER_DAILY'|'OVER_MONTHLY'|'ESCALATE_AMOUNT'|'ESCALATE_FIRST_MERCHANT';
type Evaluation = { decision: 'ALLOW'|'ESCALATE'|'DENY'; reasons: Reason[] };
evaluateMandate(signed: unknown, publicKeyPem: string, ctx: SpendContext): Evaluation
```

Rules: `MALFORMED` and `BAD_SIGNATURE` return alone; otherwise collect every reason. Expired when `now >= expires_at`. Limits are inclusive (equal is allowed). Card with no `mcc` is `MCC_MISSING`. Blocked beats allowed. Micro ignores MCC lists, but is `MICRO_NOT_ALLOWED` when `allowed_mccs` is set and `allow_micro` is not true. With `escalation.first_time_merchant`, escalate unless `firstTimeMerchant === false`. Any deny reason wins over escalation.

- [ ] **Step 1: Write failing tests.** A table test, one row per reason, each starting from an allowed baseline (`amount` $100, `mcc: '4511'`) and changing one thing; assert exact `decision` and `reasons`. Plus:

```ts
test('limits are inclusive', () => {
  expect(run({ amount: 500_000_000n }).decision).toBe('ALLOW');
  expect(run({ amount: 500_000_001n }).reasons).toEqual(['OVER_PER_TX']);
  expect(run({ amount: 100_000_000n, spentToday: 900_000_000n }).decision).toBe('ALLOW');
});
test('micro under an allowlist', () => {
  const micro = { channel: 'micro' as const, mcc: undefined, amount: 4000n };
  expect(run(micro, { allowed_mccs: ['4511'] }).reasons).toEqual(['MICRO_NOT_ALLOWED']);
  expect(run(micro, { allowed_mccs: ['4511'], allow_micro: true }).decision).toBe('ALLOW');
  expect(run(micro).decision).toBe('ALLOW');
});
test('several reasons are all reported and deny beats escalate', () => {
  const r = run({ amount: 600_000_000n, revoked: true }, { escalation: { amount_over: '250000000' } });
  expect(r.decision).toBe('DENY');
  expect(r.reasons).toEqual(expect.arrayContaining(['REVOKED', 'OVER_PER_TX']));
});
```

`run(ctxOverrides, mandateOverrides)` signs a fresh mandate and evaluates it.

- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3: Implement `evaluate.ts`.**
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat(mandate-dsl): deterministic mandate evaluation`

### Task 4: Database schema and invariants

**Files:**
- Create: `packages/db/{package.json,tsconfig.json,drizzle.config.ts}`, `packages/db/src/{schema.ts,client.ts,migrate.ts,index.ts}`, `packages/db/drizzle/` (generated tables migration plus custom `invariants` SQL)
- Test: `packages/db/test/invariants.test.ts`

**Interfaces — Produces:** `createDb(url: string, max?: number): { db: Db; pool: pg.Pool; close(): Promise<void> }`; `migrate(adminUrl: string): Promise<void>` (idempotent); table objects in camelCase (`creditBalances`, `ledgerTransactions`, …). Amount columns are `bigint` in `mode: 'bigint'`. Every `currency` column has a check `= 'USD'`.

Columns (all tables have `created_at timestamptz`; ids are `uuid`):

| Table | Columns and constraints |
|---|---|
| `organizations` | `id, name` |
| `principal_keys` | `id, org_id, principal_id, public_key`; unique (org_id, principal_id) |
| `agent_identities` | `id, org_id, did, name, status` (`ACTIVE`/`SUSPENDED`); unique (org_id, did) |
| `mandates` | `id` (= mandate_id), `org_id, agent_id, principal_key_id, document jsonb, chain_id, supersedes_id` (unique), `expires_at, revoked_at` |
| `credit_balances` | pk (org_id, currency); `limit_micros, available_micros, held_micros, receivable_micros`; checks: limit = available+held+receivable, limit ≥ 0, held ≥ 0, receivable ≥ 0 |
| `ledger_accounts` | `id, org_id, account_type, currency`; unique (org_id, account_type, currency) |
| `ledger_transactions` | `id, org_id, idempotency_key, request_hash, type, status` (`POSTED`/`REJECTED`), `amount_micros, mandate_id, hold_id, external_ref, card_ref, approval_ref, reasons text[], flags text[], spend_at, db_txid xid8`; unique (org_id, idempotency_key); unique (org_id, type, external_ref) where external_ref is not null |
| `ledger_entries` | `id, ledger_tx_id, account_id, direction` (`DEBIT`/`CREDIT`), `amount_micros` > 0 |
| `holds` | `id, org_id, mandate_id, amount_micros` > 0, `captured_micros, released_micros, over_captured_micros` ≥ 0, `status` (`OPEN`/`CLOSED`); check captured + released ≤ amount |

Invariants SQL: (a) `BEFORE UPDATE OR DELETE` row triggers and `BEFORE TRUNCATE` statement triggers on both ledger tables, raising `ledger is append-only`; (b) `BEFORE INSERT` on `ledger_transactions` overwrites `db_txid` with `pg_current_xact_id()`; (c) `BEFORE INSERT` on `ledger_entries` raises `entry outside its transaction` unless the parent is `POSTED` with `db_txid = pg_current_xact_id()`; (d) `DEFERRABLE INITIALLY DEFERRED` constraint trigger raising `unbalanced ledger transaction`; (e) role `vouch_app` (login, local password) with `SELECT, INSERT` on all tables and `UPDATE` only on `credit_balances, holds, mandates, agent_identities`.

- [ ] **Step 1: Write failing tests** with raw `pg` clients. Helper `seedTx(client, status)` inserts an org, two accounts and a transaction.

```ts
test('balanced entries commit', ...)                       // resolves
test('unbalanced entries fail at commit', ...)             // rejects /unbalanced ledger transaction/
test('no entry can be added in a later transaction', ...)  // rejects /entry outside its transaction/
test('no entry under a REJECTED transaction', ...)         // same message
test.each(['UPDATE', 'DELETE', 'TRUNCATE'])('%s is refused for the owner', ...)   // /append-only/
test('app role cannot update or disable triggers', ...)    // /permission denied|must be owner/
test('credit_balances rejects a broken invariant', ...)    // /check constraint/
```

Write each body with real statements; vitest `globalSetup` calls `migrate(process.env.DATABASE_ADMIN_URL)`, defaulting both URLs to the `.env.example` values.

- [ ] **Step 2:** Run `pnpm db:up && pnpm --filter @vouchcard/db test`. Expected: FAIL.
- [ ] **Step 3: Implement** the schema, run `drizzle-kit generate`, then `drizzle-kit generate --custom --name invariants` and fill in the SQL.
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat(db): ledger schema with append-only and balance invariants`

### Task 5: Ledger core and credit limit

**Files:** Create `apps/ledger-service/{package.json,tsconfig.json,vitest.config.ts}`, `apps/ledger-service/src/{types.ts,errors.ts,core.ts,credit-line.ts,setup.ts,balances.ts,index.ts}`; Test `apps/ledger-service/test/{helpers.ts,core.test.ts}`

**Interfaces — Produces:**
```ts
createLedger(opts: { db: Db; now?: () => Date }): Ledger
type OpBase = { orgId: string; idempotencyKey: string };
type OpResult = { status: 'POSTED'|'REJECTED'|'ESCALATION_REQUIRED'; transactionId?: string;
  holdId?: string; reasons: string[]; flags: string[] };
type Balances = { limit: Micros; available: Micros; held: Micros; receivable: Micros };
ledger.createOrganization({ name }): Promise<string>
ledger.addPrincipalKey({ orgId, principalId, publicKeyPem }): Promise<void>
ledger.registerAgent({ orgId, did, name }): Promise<string>
ledger.setCreditLimit(op: OpBase & { limit: Micros }): Promise<OpResult>
ledger.getBalances(orgId): Promise<Balances>
ledger.entryTotals(orgId): Promise<Balances>   // recomputed from ledger_entries only
```
Errors: `IdempotencyConflictError`, `ExternalRefConflictError`, `NotFoundError`, `InvalidRequestError`.

`core.ts` exports the one write path every operation uses:

```ts
runOperation(ctx, req: { op: OpBase; type: string; hashInput: object; externalRef?: string },
  body: (tx, balances: Balances) => Promise<Outcome>): Promise<OpResult>
// Outcome = { kind: 'escalate'; reasons }                       -> writes nothing
//         | { kind: 'record'; status; amount; moves: Move[]; reasons; flags; mandateId?; holdId?; cardRef?; approvalRef? }
// Move = { debit: AccountType; credit: AccountType; amount: Micros }
```
Order inside one transaction: lock `credit_balances` row `FOR UPDATE` (missing → `NotFoundError`) → look up idempotency key (same hash → stored result; else conflict) → look up (type, externalRef) (same hash → stored result; else conflict) → `body` → insert transaction, entries (skip zero moves), updated balances. `request_hash` = SHA-256 of canonical `{ type, ...hashInput }`, bigints as strings, without the idempotency key. `setCreditLimit` first inserts the balance row and four accounts `ON CONFLICT DO NOTHING`. Balance sign: limit = debits − credits; the others = credits − debits.

- [ ] **Step 1: Write failing tests.** Ledger tests connect with `DATABASE_URL` (the `vouch_app` role); `globalSetup` migrates with `DATABASE_ADMIN_URL`. `helpers.ts` exports `setup(limit = 1_000_000_000n)` returning `{ ledger, orgId, agentDid, keys, principalId, key(): string }` with a fresh org (pool max 60), and `expectReconciled(ledger, orgId)` asserting `getBalances` equals `entryTotals` and the invariant.

```ts
test('opens, raises and lowers a line', ...)      // 1000 -> 2000 -> 500 USD; available follows; reconciled
test('same key, same request returns the original result', ...)   // toEqual, one transaction row
test('same key, different request throws IdempotencyConflictError', ...)
test('two organizations may use the same key', ...)
test('20 parallel calls with one key have one effect', ...)       // all same transactionId
test.each([-1n, 10n ** 18n + 1n])('limit %s throws InvalidRequestError', ...)
```

- [ ] **Step 2:** Run `pnpm --filter @vouchcard/ledger-service test`. Expected: FAIL.
- [ ] **Step 3: Implement** the files above.
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat(ledger): idempotent locked write path and credit limits`

### Task 6: Mandate registration, replacement and spend

**Files:** Create `apps/ledger-service/src/{mandates.ts,spend.ts}`; Test `apps/ledger-service/test/mandates.test.ts`

**Interfaces — Produces:**
```ts
ledger.registerMandate({ orgId, signed: unknown }): Promise<{ mandateId: string }>
ledger.revokeMandate({ orgId, mandateId }): Promise<void>
// internal
spendFor(tx, chainId: string, now: Date): Promise<{ today: Micros; month: Micros }>
```
`registerMandate` takes the credit line lock, requires the principal's key and the agent in that org, and a valid signature (`InvalidRequestError` otherwise; duplicate `mandate_id` too). With `supersedes`: the target must belong to the same org and agent, be unrevoked and unexpired; set its `revoked_at` and copy its `chain_id`. Otherwise `chain_id = mandate_id`.

`spendFor` = over the chain, for UTC day and month of `now`: `holds` (`amount − released + over_captured`, by hold `created_at`) plus `POSTED` `MICRO_DEBIT` and `FORCE_POST` transactions (by `spend_at`).

- [ ] **Step 1: Write failing tests** (spend inheritance is tested in Task 7).

```ts
test('registers a signed mandate', ...)
test.each(['bad signature', 'unknown principal', 'unknown agent', 'duplicate id'])('refuses %s', ...)
test('replacement revokes the old mandate and keeps its chain', ...)
test('cannot replace a revoked mandate or another agent\'s', ...)
test('two replacements at once: exactly one wins', ...)  // allSettled: 1 fulfilled, 1 InvalidRequestError
test('cannot revoke another organization\'s mandate', ...)   // NotFoundError
```

- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3: Implement** `mandates.ts` and `spend.ts`.
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat(ledger): mandate registration and replacement`

### Task 7: Holds and micro debits

**Files:** Create `apps/ledger-service/src/spending.ts`; Test `apps/ledger-service/test/spending.test.ts`

**Interfaces — Produces:**
```ts
type SpendOp = OpBase & { mandateId: string; agentDid: string; amount: Micros; currency: string;
  firstTimeMerchant?: boolean; approvalRef?: string };
ledger.reserveHold(op: SpendOp & { mcc: string }): Promise<OpResult>   // type RESERVE_HOLD
ledger.microDebit(op: SpendOp): Promise<OpResult>                      // type MICRO_DEBIT
```
Both: amount in `(0, MAX_MICROS]` else `InvalidRequestError`; mandate must exist in the org (`NotFoundError`). Inside the lock: `spendFor`, `evaluateMandate`, then add `AGENT_SUSPENDED` if the agent is not `ACTIVE` and `INSUFFICIENT_CREDIT` if `amount > available`. Any denial → record `REJECTED`, no moves. Else `ESCALATE` without `approvalRef` → return `ESCALATION_REQUIRED`, write nothing. Else post: hold `available → holds` (and insert `holds` row), micro `available → receivables`.

- [ ] **Step 1: Write failing tests.**

```ts
test('50 parallel $100 holds on $1000: exactly 10 post', async () => {
  const r = await Promise.all(Array.from({ length: 50 }, () => reserve(100_000_000n)));
  expect(r.filter(x => x.status === 'POSTED')).toHaveLength(10);
  expect(r.filter(x => x.reasons.includes('INSUFFICIENT_CREDIT'))).toHaveLength(40);
  expect(await ledger.getBalances(orgId)).toEqual(
    { limit: 1_000_000_000n, available: 0n, held: 1_000_000_000n, receivable: 0n });
  await expectReconciled(ledger, orgId);
});
test('50 parallel holds cannot exceed a $300 daily limit', ...)   // exactly 3 POSTED, rest OVER_DAILY
test('a declined hold stays declined after the limit rises', ...)  // same key -> same REJECTED
test('escalation writes nothing and the same key succeeds with approvalRef', ...)
test('sub-cent micro debit moves 4000 micros to receivable', ...)
test('suspended agent is rejected', ...)
test('a setCreditLimit key reused for reserveHold throws IdempotencyConflictError', ...)
test('replacement inherits spend; the old mandate is refused', ...) // OVER_DAILY on new; REVOKED on old
test('spend resets at UTC midnight and month start', ...)
// inject now: 2027-01-31T23:59:59Z then 2027-02-01T00:00:00Z
```

- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3: Implement `spending.ts`.**
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat(ledger): mandate-gated holds and micro debits`

### Task 8: Capture, release, repayment, force-post

**Files:** Create `apps/ledger-service/src/settlement.ts`; Test `apps/ledger-service/test/{settlement.test.ts,stress.test.ts}`; Modify `README.md`

**Interfaces — Produces:**
```ts
ledger.captureHold(op: OpBase & { holdId: string; amount: Micros; settlementRef: string; final?: boolean })  // CAPTURE_PARTIAL; final defaults true
ledger.releaseHold(op: OpBase & { holdId: string })                                   // RELEASE_HOLD
ledger.repayBalance(op: OpBase & { amount: Micros; paymentRef: string })              // REPAY_BALANCE
ledger.forcePost(op: OpBase & { amount: Micros; settlementRef: string; cardRef?: string; mandateId?: string })  // FORCE_POST
// all return Promise<OpResult>
```
Capture: `fromHold = min(amount, remaining)` (0 if closed), `excess = amount − fromHold`; move `holds → receivables` fromHold, `available → receivables` excess (flag `OVER_CAPTURE`), and on final `holds → available` the rest, then close. Never rejected for amount or state. Release of a closed hold and repayment above receivable throw `InvalidRequestError`. Force-post is flagged `FORCE_POST`; a given `mandateId` must be in the org. A hold ID outside the org → `NotFoundError`.

- [ ] **Step 1: Write failing tests** (amounts in USD; assert balances after each, then `expectReconciled`).

| Test | Expectation |
|---|---|
| hold 100, capture 82 | receivable 82, available 918, held 0 |
| hold 100, capture 40 `final:false`, then 30 | held 0, receivable 70, available 930 |
| hold 100, capture 120 | receivable 120, available 880, `OVER_CAPTURE` |
| hold 100, release, capture 50 | receivable 50, `OVER_CAPTURE` |
| force-post 1500 on a 1000 line | available −500, `FORCE_POST`; next hold `INSUFFICIENT_CREDIT` |
| force-post naming a mandate | counts toward its daily limit |
| repay 82 after capture; repay more than owed | restores available; `InvalidRequestError` |
| same settlement/payment ref under a new key | same result, one effect (capture, force-post, repay) |
| same ref, different amount | `ExternalRefConflictError` |
| amount 0 or −1 on all four operations | `InvalidRequestError` |
| other organization captures or releases the hold | `NotFoundError` |

`stress.test.ts`: create 20 holds, then run captures, releases, repayments and new holds all at once with `Promise.allSettled`; every rejection must be `InvalidRequestError`, then `expectReconciled`.

- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3: Implement `settlement.ts`.**
- [ ] **Step 4:** Run `pnpm test && pnpm typecheck`. Expected: all packages PASS.
- [ ] **Step 5:** Add to `README.md`: what Phase 1 contains and how to run it (`pnpm install`, `pnpm db:up`, `pnpm test`).
- [ ] **Step 6: Commit message:** `feat(ledger): capture, release, repayment and force-post`
