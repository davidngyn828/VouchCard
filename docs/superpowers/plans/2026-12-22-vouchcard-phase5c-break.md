# VouchCard Phase 5c (chaos testing) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove that no crash, lost message or unavailable store leaves money wrong or a purchase stuck, and fix what does.

**Architecture:** Four fixes first (three new steps in the existing sweep, one in the MCP server), each driven by its own failing test. Then a test-only package that builds the real services over a database and Redis connection that can "die" after its Nth write, runs every flow once per write, recovers, and checks the books.

**Tech Stack:** TypeScript, Vitest, Drizzle + pg, ioredis, Fastify, real PostgreSQL and Redis.

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase5c-break-design.md`

## Global Constraints

- Never `git commit`, `push`, create or switch branches. There are no commit steps: the user gets one commit message at the end.
- Money is `bigint` micro-dollars; limit = available + holds + receivables; ledger tables are append-only.
- Real PostgreSQL and Redis. No database mocks. No Docker commands. No test calls the Anthropic API.
- Card tokens, payment headers, signatures and secrets are never logged.
- No production code exists only to make a test fail: no hooks, no flags.
- The card webhook gains no new work.
- Sweep margin: 5 minutes. Reason code: `INTERRUPTED`.
- The new package adds no more than about 5 minutes to `pnpm test`.
- Tests share one database: assert per organization, never on a sweep's global counts.

## Review Focus

1. A request still running when the sweep gives up on it: the late write loses and leaves no usable card (Task 1).
2. A person approves in the last second of the window: the sweep leaves it alone for 5 more minutes (Task 1).
3. One row that can never be replayed: the other rows are still posted (Tasks 2 and 3).
4. The payment service is down when the MCP server re-asks: the earlier answer stands, never "nothing was charged" (Task 4).
5. Redis is emptied after a purchase was approved: the charge is declined, the books are sound and nothing is left open (Task 7).

---

### Task 1: Interrupted clearances

**Files:**
- Modify: `apps/intent-gatekeeper/src/{issue,clear,decide}.ts`, `temporal/workflows/src/sweep.ts`, `apps/api-gateway/src/evidence.ts`, `apps/web-console/lib/words.ts`, `apps/web-console/app/activity/page.tsx`, `apps/web-console/app/evidence/[id]/page.tsx`
- Test: `temporal/workflows/test/interrupted.test.ts`, `apps/intent-gatekeeper/test/late.test.ts`, `apps/api-gateway/test/evidence.test.ts`, `apps/web-console/test/lib.test.ts`

**Interfaces:**
- Produces: `SweepResult.interrupted: number`. `setStatus(deps, id, values): Promise<ClearanceRow>` now writes only a row still `PROCESSING`; otherwise it returns the current row, first setting that clearance's cards to `USED` unless the row is `APPROVED`. `issue()` returns the row untouched if it is not `PROCESSING`. `words.ts` exports `reason(code: string): string`, where `INTERRUPTED` reads `interrupted before it finished` and any other code is returned unchanged.

- [ ] **Step 1: Write the failing sweep tests** in `interrupted.test.ts`, inserting clearances and cards as `helpers.ts` `charge()` does:
  - `a first request stuck for over five minutes is denied and its card closed`: at 4 min still `PROCESSING`; at 6 min `{ status: 'DENIED', reasons: ['INTERRUPTED'] }`, card `USED`.
  - `an approved request is left until five minutes after its window ended`: `decisionSignature` set, `createdAt` an hour old, `expiresAt` = now: at 4 min `PROCESSING`, at 6 min `DENIED`.
  - `rows that are not processing are untouched`: `APPROVED` and `PENDING_APPROVAL` keep their status and cards at 8 days.
- [ ] **Step 2: Write the failing late-request test** in `late.test.ts`: `a request that finishes after it was given up cannot approve`. Set `verifier.answer` to a promise the test resolves; while `clear()` waits, update the row to `DENIED`/`['INTERRUPTED']` through `db`; resolve `MATCH`. Assert the response is `{ status: 'DENIED', reasons: ['INTERRUPTED'] }` with no `cardToken`, and no card for it is `ACTIVE`. Add `an approval whose saved answer is lost keeps its card`: an `issue()` whose `APPROVED` update commits and then throws leaves the row `APPROVED` and the card `ACTIVE`.
- [ ] **Step 3: Run** `pnpm --filter @vouchcard/workflows exec vitest run interrupted` and `pnpm --filter @vouchcard/intent-gatekeeper exec vitest run late`. Expected: FAIL (rows stay `PROCESSING`; the late request returns `APPROVED`). The lost-answer test may pass already; it guards the change.
- [ ] **Step 4: Implement the guard** in `issue.ts` (`setStatus`, `issue`); `clear.ts` and `decide.ts` need no write of their own. Then the sweep step: one database transaction that updates the clearances (cut-off on `createdAt` when `decisionSignature` is null, on `expiresAt` otherwise) and closes their cards.
- [ ] **Step 5: Write the failing wording tests**: evidence of an unsigned `DENIED`/`INTERRUPTED` clearance has approval `UNDECIDED`; `reason('INTERRUPTED')` is `'interrupted before it finished'`. Implement, and use `reason` where the two pages list reasons.
- [ ] **Step 6: Run** the four packages' tests. Expected: PASS.

### Task 2: Card events that were saved but not posted

**Files:**
- Create: `apps/settlement-service/src/replay.ts`
- Modify: `apps/settlement-service/src/{app,record,apply}.ts`, `temporal/workflows/{package.json,src/sweep.ts}`
- Test: `temporal/workflows/test/replay-events.test.ts`

**Interfaces:**
- Produces: `replayEvents(deps: Omit<Deps, 'secret'>, before: Date): Promise<{ posted: number; failed: number }>`, exported from `@vouchcard/settlement-service`; `recordEvent` and `applyEvent` take `Omit<Deps, 'secret'>`. `SweepResult.events: number`; its failures add to `failed`.

- [ ] **Step 1: Write the failing tests.** Make an unposted event with `recordEvent` over a ledger whose `captureHold` rejects.
  - `a capture that was never posted is posted by the sweep, once`: `owed` 0 before; after a sweep at 6 min `owed` 100, the row's outcome `POSTED`; a second sweep and a redelivery change nothing.
  - `a recent event is left to its redelivery`: at 1 min outcome is still null.
  - `a capture and a reversal left unposted apply in the order received`.
  - `one event that cannot be posted does not stop the next`: `failed >= 1`, the other posted.
- [ ] **Step 2: Run** `pnpm --filter @vouchcard/workflows exec vitest run replay-events`. Expected: FAIL, outcome stays null.
- [ ] **Step 3: Implement** `replayEvents`: rows with null outcome and `createdAt < before`, oldest first; `deps.adapter.parseEvent(row.payload)` then `recordEvent`; catch per row and log the event ID with `safeError`. Call it from `sweep` with `simulatedIssuer` and the 5-minute cut-off.
- [ ] **Step 4: Run** the workflows and settlement tests. Expected: PASS.

### Task 3: Repayments that were claimed but not posted

**Files:**
- Modify: `apps/billing-service/src/{app,repay}.ts`, `temporal/workflows/{package.json,src/sweep.ts}`
- Test: `temporal/workflows/test/replay-repayments.test.ts`

**Interfaces:**
- Produces: `replayRepayments(deps: { db: Db; ledger: Ledger }, before: Date): Promise<{ posted: number; failed: number }>`, exported from `@vouchcard/billing-service`. `SweepResult.repayments: number`.

- [ ] **Step 1: Write the failing tests** (`receiveRepayment` over a ledger whose `repayBalance` rejects, after a captured 100): `a claimed repayment is posted by the sweep, once` (owed 100 before, 0 after; a second sweep and a redelivery change nothing); `a recent one is left alone`; `one that cannot be posted does not stop the next`.
- [ ] **Step 2: Run** `pnpm --filter @vouchcard/workflows exec vitest run replay-repayments`. Expected: FAIL, owed stays 100.
- [ ] **Step 3: Implement**: `bank_payments` older than `before` with no `ledger_transactions` row of the same org and key `bank:{paymentRef}`; post with `repayBalance({ orgId, idempotencyKey: ref, amount, paymentRef: ref })`, the same `ref` as `receiveRepayment`.
- [ ] **Step 4: Run** the workflows and billing tests. Expected: PASS.

### Task 4: A settled answer for micro-payments

**Files:**
- Modify: `apps/mcp-server/src/pay.ts`
- Test: `apps/mcp-server/test/settled.test.ts`

**Interfaces:**
- Consumes: `POST /v1/payments` with the same key and terms returns `{ state: 'SIGNED' | 'PAID' | 'FREED', ... }`.
- Produces: no new exports. On a repeat call for a purchase that holds a signature and whose kept answer is absent or `mayBeCharged: true`, the payer asks the service first. `FREED`: `{ status: 'failed', mayBeCharged: false, message: 'this payment was given up and nothing was charged; to try again, use a new purchaseId' }`, kept. `PAID`: the message begins `you were charged for this`, and `mayBeCharged` stays true. `SIGNED` or no answer: behaviour unchanged.

- [ ] **Step 1: Write the failing tests** using `odd()` from `pay.test.ts` (move it to `helpers.ts`), setting the payment row's state through `db`:
  - `once the money is given back the agent is told nothing was charged`: for a withheld (echoed) answer and for a seller answering 500.
  - `once it is billed the agent is told it was charged`.
  - `while still undecided the answer stands`.
  - `if the payment service cannot be asked the earlier answer stands` (a `fetch` that throws on the second payment call).
  - `a paid purchase is not asked about again`.
- [ ] **Step 2: Run** `pnpm --filter @vouchcard/mcp-server exec vitest run settled`. Expected: FAIL, the old answer repeats.
- [ ] **Step 3: Implement** in `payer`: a re-ask step ahead of returning `entry.result` and ahead of resending the signature.
- [ ] **Step 4: Run** the MCP tests. Expected: PASS.

### Task 5: The harness, and stops during a purchase

**Files:**
- Create: `packages/chaos/{package.json,tsconfig.json,vitest.config.ts}`, `packages/chaos/test/{global-setup,mortal,world,sound}.ts`, `packages/chaos/test/{mortal,stop-purchase}.test.ts`

**Interfaces:**
- Produces (in `@vouchcard/chaos`, `fileParallelism: false`):
  - `mortal(): { db: Db; redis: Redis; writes(): number; dieAfter(n: number): void; dead(): boolean; close(): Promise<void> }`
  - `everyStop(flow: (m: Mortal) => Promise<Case>): Promise<number>` where `Case = { act(): Promise<unknown>; recover(): Promise<void>; check(): Promise<void> }`. It runs once with no death to count writes `W`, then once for each `k` in 1..`W` with `dieAfter(k)` set before `act`, ignoring what `act` throws. A failure names `k`. Returns `W`.
  - `world()`: organization (limit 10 000), principal, agent, mandate, and builders `services(db, redis)` for gatekeeper, webhook, settlement, billing and payment apps.
  - `jobs(minutes: number)`: `sweep` and `resolvePayments` with the clock moved forward.
  - `sound(orgId)`: the stored balances equal the entry totals; limit = available + held + receivable; no clearance `PROCESSING`, no card transaction `PENDING`, no payment `RECEIVED`, no `card_events` row without outcome, no `bank_payments` without its posting; every `OPEN` hold belongs to an `AUTHORIZED` transaction or a `SIGNED` payment; at most one `AUTHORIZED` transaction per clearance.

`mortal` wraps a `pg.Pool` (then `drizzle(pool, { schema })`) and an ioredis client. A write is: an `insert`, `update` or `delete` outside a transaction; the `commit` of a transaction that ran one; a Redis `set`, `eval` or `multi().exec()`. When write `n` has landed, that call rejects and so does every later one, reads and rollbacks included. A dead instance releases pg clients with `release(true)`, so nothing keeps a lock.

- [ ] **Step 1: Write the failing harness tests** in `mortal.test.ts`: after `dieAfter(1)` the first insert rejects but its row is there; a following select and Redis `get` reject; a transaction counts once, at commit; a dead instance holds no row lock (another connection can `for update` at once).
- [ ] **Step 2: Implement** `mortal.ts`. Run `pnpm --filter @vouchcard/chaos exec vitest run mortal`. Expected: PASS.
- [ ] **Step 3: Write** `stop-purchase.test.ts`, one `everyStop` each, on a fresh organization per run:
  - `clearance approved outright`: retry with the same key; if `still being processed`, run `jobs(6)` and retry. End: `APPROVED`, or `DENIED`/`INTERRUPTED` after which a new key is `APPROVED`.
  - `clearance held for a person`, then `the person's approval`, then `their rejection`: never a usable card after `REJECTED`. Whenever the agent is told `APPROVED`, the card's unlock exists.
  - `card authorization`: the issuer asks again with the same transaction ID. What it is told matches `card_transactions.state`; `APPROVED` means one open hold.
  - In every case `recover` retries then runs `jobs(20)`, and `check` calls `sound` and then asserts the case's expected totals.
- [ ] **Step 4: Run** `pnpm --filter @vouchcard/chaos exec vitest run stop-purchase`. Expected: PASS. A failure is a finding: add a failing test beside the code it is in, fix it, and ledger it. A fix that needs a product decision stops for the user.

### Task 6: Stops during money movement, jobs and checkout

**Files:**
- Test: `packages/chaos/test/{stop-money,stop-checkout}.test.ts`

**Interfaces:**
- Consumes: everything Task 5 produces.

- [ ] **Step 1: Write** `everyStop` cases for: full capture, partial capture, reversal, refund (each once with redelivery and once with none, so only the sweep recovers); bank repayment (both ways); micro-payment request (agent retries with the same key) and `resolvePayments` with the chain nonce used and unused; `issueStatements`; and `sweep` itself over a world holding a stale hold, a stuck clearance, an unposted event and an unposted repayment.
- [ ] **Step 2: Write** `stop-checkout.test.ts`: the proxy built with a mortal Redis, against the real simulator and demo shop, for `token` and `autofill`. After a stop the agent calls again; once the clearance has run out the answer is `paid` or `declined`, never `unknown`, and it matches the books with at most one charge.
- [ ] **Step 3: Run** `pnpm --filter @vouchcard/chaos exec vitest run stop-money stop-checkout`. Expected: PASS; findings as in Task 5 Step 4.

### Task 7: Lost, repeated, reordered and unavailable

**Files:**
- Test: `packages/chaos/test/{messages,stores}.test.ts`

- [ ] **Step 1: Write** `messages.test.ts`: the answer to a committed clearance, approval, authorization, capture, repayment and payment is lost and the caller repeats; the request itself is lost for each and nothing changes; each of those sent twice at once posts once; a capture and a reversal before their authorization; a redelivery after the sweep has already posted; the card simulator with a `fetch` that drops the answer to authorizations.
- [ ] **Step 2: Write** `stores.test.ts`: with the database pool closed and with Redis closed, no charge is approved and nothing is posted; `redis emptied after approval` declines the charge, then `sound` holds after `jobs(20)`; jobs not run for 8 days then run once leaves the books sound.
- [ ] **Step 3: Run** `pnpm --filter @vouchcard/chaos exec vitest run messages stores`. Expected: PASS; findings as in Task 5 Step 4.

### Task 8: Real kills and the results table

**Files:**
- Create: `packages/chaos/test/{processes.ts,kill.test.ts}`, `docs/failure-behavior.md`

**Interfaces:**
- Produces: `start(app: string, env: Record<string, string>): Promise<{ url: string; kill(): Promise<void> }>` spawning `node --import tsx apps/<app>/src/server.ts` on ports 4701-4706 (so `SIGKILL` hits the service itself); `blocked(): Promise<void>` polling `pg_stat_activity` every 20 ms for a lock wait.

- [ ] **Step 1: Write** `kill.test.ts`, one case per service. The test takes a lock on an owner connection, sends the request, awaits `blocked()` (for the proxy, the shop receiving the token), kills, releases the lock, restarts, retries as the caller, runs `jobs(20)` and calls `sound`.

  | Service | Lock held | Stops at |
  |---|---|---|
  | intent-gatekeeper (`VERIFIER=fake`) | `lock table virtual_cards in exclusive mode` | issuing the card |
  | jit-auth-engine | the credit line row `for update` | placing the hold (its lock timeout is 500 ms: kill at once) |
  | settlement-service | the credit line row | posting a capture |
  | billing-service | the credit line row | posting a repayment |
  | payment-service | the credit line row | reserving |
  | enclave-proxy (token method) | no lock: a test shop withholds its answer | after the token was sent |

  The statement already waiting may still commit after the kill: assert the end state, not which way it went.
- [ ] **Step 2: Run** `pnpm --filter @vouchcard/chaos exec vitest run kill`. Expected: PASS, and no `server.ts` process left running.
- [ ] **Step 3: Write** `docs/failure-behavior.md`: columns Failure, What the caller sees, What the books show meanwhile, What clears it up, How long, Proved by. One row per flow and fault kind, using measured behaviour. A "Known gaps" list: a capture that never reaches us (hold released after 7 days, nothing billed), a restarted MCP server's forgotten purchases, and anything else found.
- [ ] **Step 4: Run** `pnpm exec turbo run test typecheck --concurrency=1 --force`. Expected: every task succeeds; record the chaos package's duration (at most about 5 minutes).
