# VouchCard Phase 1: credit ledger and signed mandates

Status: approach approved 2026-12-22.

Items marked **(call)** were filled in while writing this document and were not discussed. Check those.

## Intent

VouchCard lets businesses and consumers give AI agents spending power that is limited to rules a human has signed. Phase 1 builds the two things every later phase depends on: a credit ledger that stays correct under concurrency and retries, and a signed rulebook (the mandate) that decides what an agent may spend.

It is meant as the foundation of a real product, so money correctness comes first.

## Goals

- A TypeScript monorepo (Turborepo, pnpm, Drizzle, Vitest, PostgreSQL) with `packages/db`, `packages/mandate-dsl` and `apps/ledger-service`.
- An append-only, double-entry ledger with idempotent operations.
- Signed mandates with deterministic rule evaluation.
- Tests proving that 50 parallel holds cannot overdraw a credit line or break a mandate limit.
- A root `CLAUDE.md` summarizing the architecture, subsystems and git rule.

## Non-goals (later phases)

HTTP API, JIT webhook, Redis, LLM verification, card issuers, x402/MPP protocol handling, Temporal (including hold expiry), approval workflow, MCP server, PCI proxy, web console, refunds, reversals of settled charges, disputes, statements, interchange and fees, currencies other than USD.

## Anti-goals

- A ledger that can be edited after the fact.
- Spending limits that hold one request at a time but fail when requests arrive together.
- Mocks standing in for the database in ledger tests.

## Approaches

| Option | Trade-off |
|---|---|
| **A. Entries plus a locked running balance (chosen)** | Fast. Balance and entries change in one transaction. Stores a balance, which bends the original "no stored balances" rule, so entries remain the source of truth and tests check the two match. |
| B. Sum the entries on every operation | No stored balance, but slows as history grows, threatening the later 100 ms target. |
| C. TigerBeetle plus PostgreSQL | Highest throughput, but a second datastore to run and keep consistent. |

## Constraints

- No commits, pushes or branch changes by the implementer. Provide commit messages instead.
- Local machine: Node 24, pnpm 11, Docker. PostgreSQL runs in Docker (version 17) **(call)**.

## Money

All amounts are integer millionths of a US dollar ("micros"), `bigint` in PostgreSQL and TypeScript, so sub-cent charges are exact. In JSON they are decimal strings. No floating point anywhere. Currency columns exist, but only `USD` is accepted.

## Ledger

### Buckets

Each organization has one USD credit line **(call)**, shared by all its agents.

| Account | Meaning |
|---|---|
| `CREDIT_LINE_LIMIT` | Total underwritten credit |
| `AVAILABLE_CREDIT` | Free to spend |
| `PENDING_AUTH_HOLDS` | Reserved, not yet settled |
| `SETTLED_RECEIVABLES` | Spent, owed by the customer |

These are credit-tracking buckets, not general-ledger accounts. `REPAYMENT_CLEARING`, `NETWORK_FEES` and `INTERCHANGE_REVENUE` are added when real money moves **(call)**.

Invariant: limit = available + holds + receivables.

Balances are reported as: limit = debits − credits; the other three = credits − debits.

### Operations

Every operation writes balanced entries. Every amount passed to an operation or stored on an entry must be above zero; a new credit limit may be zero **(call)**.

| Operation | Debit → Credit | Rules |
|---|---|---|
| Set credit limit (also opens the line) | increase: limit → available; decrease: available → limit | Lowering below current use is allowed and leaves available negative. |
| `RESERVE_HOLD` | available → holds | Needs a passing mandate check and amount ≤ available. |
| `CAPTURE_PARTIAL` | holds → receivables | See below. |
| `RELEASE_HOLD` | holds → available | Releases all that remains and closes the hold. |
| `MICRO_DEBIT` | available → receivables | Needs a passing mandate check and amount ≤ available. |
| `REPAY_BALANCE` | receivables → available | Amount ≤ receivables; overpayment is rejected **(call)**. Stores the external payment reference. |
| `FORCE_POST` | available → receivables | A settlement with no authorization. Never rejected for lack of credit. Flagged. Carries card and mandate references when known. |

**Capture** takes `final` (default `true`) **(call)**. A final capture releases any remainder and closes the hold. `final: false` leaves the hold open for further captures.

A capture is a settlement that has already happened, so it is never rejected for amount or hold state **(call)**. Whatever exceeds the hold's remainder (all of it, if the hold is closed) is drawn from available credit, even below zero, and flagged.

While available is negative or too small, new holds and micro debits are rejected.

Flags are a column on the transaction that risk tooling can query. Alerting comes later.

### Concurrency

- Each credit line has one row in `credit_balances` holding the four figures.
- Every operation starts a transaction and locks that row (`SELECT ... FOR UPDATE`) before reading anything else, including the idempotency key. All writes for one organization are therefore serialized; READ COMMITTED is sufficient.
- Mandate daily and monthly spend is summed inside that same lock. Otherwise parallel requests could each pass the limit check.

### Idempotency

- Every operation requires a key, unique per organization, stored on `ledger_transactions` with a hash of the request.
- Same key and same request returns the original result. Same key with a different request is an error.
- Capture, force-post and repayment also require the external settlement or payment reference, unique per organization and operation type. The same reference with the same details under a new key returns the original result; with different details it is an error. This stops a redelivered event posting twice **(call)**.
- A declined hold or micro debit is also recorded (status `REJECTED`, no entries), so a retry gets the same answer even if credit has since freed up **(call)**.

### Enforced by the database

- Triggers reject `UPDATE`, `DELETE` and `TRUNCATE` on `ledger_transactions` and `ledger_entries`.
- A deferred constraint trigger requires debits = credits for each transaction.
- Entries can only be inserted in the database transaction that created their `ledger_transactions` row, and never under a `REJECTED` one **(call)**.
- `credit_balances` checks: limit = available + holds + receivables; holds ≥ 0; receivables ≥ 0. Available may be negative.
- The service connects as a role that does not own the tables, so it cannot disable the triggers.

### Tables

`organizations`, `principal_keys`, `agent_identities`, `mandates`, `credit_balances`, `holds`, `ledger_accounts`, `ledger_transactions`, `ledger_entries`.

The other tables in the original blueprint arrive with the phase that uses them **(call)**. The credit limit lives only in the ledger, not also on `organizations`, to avoid two sources of truth **(call)**.

### Service shape

`apps/ledger-service` is a TypeScript module with typed functions for the operations above, plus mandate registration and revocation, and balance reads. No HTTP server yet **(call)**. Every function takes the organization ID, and referencing another organization's hold or mandate fails.

## Mandates (`packages/mandate-dsl`)

### Contents

- `version` (of the format, not a revision number), `mandate_id`, `principal_id`, `agent_did`
- `supersedes` (optional): the mandate this one replaces
- `allow_micro`: whether micro debits are allowed despite an allowlist, default `false`
- `max_per_tx`, `daily_limit`, `monthly_cap` (amounts)
- `allowed_mccs` (optional), `blocked_mccs`
- `allowed_currencies` (only `USD` for now)
- `expires_at`
- `semantic_objective`: text, signed and stored, not evaluated until Phase 2
- `escalation`: optional `amount_over` and `first_time_merchant`

The daily velocity limit is an amount of money, not a transaction count **(call)**. Days and months are UTC calendar periods **(call)**.

### Several mandates and replacement

An agent can hold several live mandates. Each has its own limits, and together they are capped by the credit line.

A mandate is never edited. To change one, sign a new mandate with `supersedes` set. Registering it revokes the old one, and the old one's spend (following the whole chain) counts against the new one's daily and monthly limits **(call)**. Only a live mandate of the same agent can be superseded. A `mandate_id` cannot be registered twice. Holds made under a revoked mandate can still be captured or released.

Registering and revoking take the credit line lock, so they cannot race a hold.

### Signing

- Ed25519 through Node's built-in `crypto`.
- The signed bytes are a fixed domain prefix plus canonical JSON (RFC 8785), so key order cannot change the signature.
- The verifying key comes from `principal_keys`, never from the mandate itself.
- Passkey (WebAuthn) approval comes with the approval screens in a later phase.

### Evaluation

A pure function: signed mandate, public key and spending context in; `ALLOW`, `ESCALATE` or `DENY` out, with every reason that applied.

It denies on: bad signature, revoked, expired, wrong agent, currency, blocked or not-allowed MCC, over per-transaction, daily or monthly limit, and non-positive amounts. It fails closed on malformed input.

- MCC rules apply to card spending. Micro debits have no MCC, so when a mandate has `allowed_mccs` they are denied unless it sets `allow_micro`. Without an allowlist they are allowed.
- A blocked MCC wins over an allowed one.
- A suggested blocked list (gambling `7995`; cash and quasi-cash `6010`, `6011`, `6051`, `4829`) is exported, but only applies if the signed mandate contains it **(call)**. Gift cards cannot be caught reliably by MCC; that is Phase 2's semantic check.

### Spend counted against limits

Captured amounts (including over-captures), outstanding holds, micro debits and force-posts that name the mandate, dated by when the hold or debit was created. Released amounts do not count. Repayments do not reset limits.

### Escalation

The ledger rejects an `ESCALATE` result unless the caller passes an approval reference. An unapproved escalation records nothing under the idempotency key, so the approved retry can reuse it **(call)**. Phase 1 records the reference but cannot verify it; the caller is trusted. `first_time_merchant` is supplied by the caller **(call)**.

## Tests

All ledger tests run against real PostgreSQL.

- 50 parallel holds of $100 on a $1,000 line: exactly 10 succeed; balances are right.
- The same with a mandate daily limit below the credit line.
- A mix of parallel holds, captures, releases and repayments: the invariant holds and `credit_balances` equals the sums of the entries.
- Parallel requests with one idempotency key: one effect.
- Capture cases: partial with release, multi-capture, over-capture, capture after release.
- A repeated settlement or payment reference posts once.
- Zero and negative amounts are rejected.
- The database rejects update, delete, truncate and unbalanced entries.
- Signing: tampered field, wrong key, reordered keys.
- A test for each denial and escalation rule.
- A replacement mandate inherits spend, and the old one is refused.
- Micro debits under an allowlist, with and without `allow_micro`.

## Left to the builder

File layout inside each package, function and column names, error types, migration tooling details and test fixtures.
