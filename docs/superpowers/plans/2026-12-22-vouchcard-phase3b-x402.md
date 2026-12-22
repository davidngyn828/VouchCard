# Phase 3 part 2: x402 Micro-payments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent pays an x402 seller from its VouchCard credit line, with every signed payment ending up billed or freed.

**Architecture:** A new `apps/payment-service` records, reserves and signs. `packages/rail-adapters` holds the x402 formats, signing and a simulated chain. A Temporal job bills or frees each signed payment according to the chain.

**Tech Stack:** TypeScript, Fastify, Drizzle, PostgreSQL, viem 2.58, Temporal, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase3b-x402-design.md`

## Global Constraints

- Never `git commit`, `push`, create or switch branches. Each task ends with a commit message to report instead.
- Money is `bigint` micro-dollars; decimal strings in JSON; limit = available + holds + receivables.
- Do not edit migrations 0000–0006. New tables need their own grants to `vouch_app`, column-level for updates.
- Tests use real PostgreSQL. No database mocks. No test touches a public network.
- Never log an error message, header, signature, payload or key; use `safeError`.
- x402 version 2, scheme `exact`, EIP-3009. Supported asset: USDC on `eip155:84532`, token `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, domain name `USDC`, version `2`. Check these four against the x402 and USDC documentation before writing them; ledger a ruling if they differ.
- Ceiling 1_000_000 micros per payment. Signature lifetime `min(maxTimeoutSeconds, 300)` s. Free only after expiry + 60 s. Stale `RECEIVED` after 5 minutes. Job every minute.
- Ledger keys: `x402:{paymentId}` (reserve), `x402:capture:{paymentId}`, `x402:release:{paymentId}`; settlement reference `x402:{paymentId}`.
- Addresses are stored and compared in lowercase.

## Review Focus

1. Two requests with one idempotency key arriving together: one payment, one hold, at most one distinct header. (Task 4)
2. The job freeing a stale payment while its request is still running: the request returns no signature and no hold stays. (Task 5)
3. A seller's terms naming another token, network or signing domain: refused or ignored, never signed. (Task 2)
4. Amounts written as `0`, negative, fractional, `1e6` or longer than any real amount: refused. (Task 2)
5. A crash after the capture posts but before the payment is marked `PAID`: billed once. (Task 5)

---

### Task 1: Seller list, micro reservation, tables

**Files:**
- Modify: `packages/mandate-dsl/src/{schema.ts,evaluate.ts}`, `apps/ledger-service/src/spending.ts`, `packages/db/src/schema.ts`
- Create: `packages/db/drizzle/0007_payments.sql` (generated), `0008_payment_grants.sql` (custom)
- Test: `packages/mandate-dsl/test/payees.test.ts`, `apps/ledger-service/test/micro-hold.test.ts`, `packages/db/test/invariants.test.ts`

**Interfaces — Produces:**
- Mandate field `allowed_payees?: string[]`, each `/^0x[0-9a-f]{40}$/`.
- `SpendContext.payee?: string`: a listed payee removes `ESCALATE_FIRST_MERCHANT`.
- `ledger.reserveMicroHold(op: SpendOp & {payee: string}): Promise<OpResult>`: a hold, evaluated on channel `micro`; `payee` is part of the request hash.
- Table `payments`: `orgId`, `agentId`, `mandateId`, `idempotencyKey` (unique with org and agent), `requestHash`, `network`, `asset`, `payer`, `payTo`, `amountMicros`, `nonce`, `validBefore`, `holdId?`, `state` (`RECEIVED|REFUSED|SIGNED|PAID|FREED`), `reasons text[]`, `header?`, `createdAt`. App role updates only `holdId, state, reasons, header`.
- Table `chainUses` (`simulated_chain_uses`): `network, asset, payer, nonce` (primary key), `createdAt`. App role selects and inserts.

- [ ] **Step 1: Write failing tests**
```ts
test('a listed payee is not first-time; another still escalates', ...)
test('a mandate without the list still verifies', ...)
test('an uppercase or short address is invalid', ...)
test('reserveMicroHold holds and counts against the daily limit', ...)
test.each(['MICRO_NOT_ALLOWED', 'OVER_PER_TX', 'OVER_DAILY', 'INSUFFICIENT_CREDIT'])('rejects %s', ...)
test('escalation without approval writes nothing', ...)
test('20 concurrent micro holds cannot pass the daily limit', ...)
// invariants: unique idempotency key per org and agent; the app role cannot update amount or pay_to, or delete
```
- [ ] **Step 2:** `pnpm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement**, then `pnpm --filter @vouchcard/db generate`.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: seller list, micro-payment holds and payment tables`

### Task 2: x402 formats, signing and the simulated chain

**Files:**
- Create: `packages/rail-adapters/src/x402/{assets.ts,terms.ts,sign.ts,chain.ts,facilitator.ts}`, `test/x402.test.ts`, `test/global-setup.ts`, `vitest.config.ts`
- Modify: `packages/rail-adapters/{package.json,src/index.ts}`

**Interfaces — Produces:**
```ts
type Terms = { network; asset; payTo; amountMicros: bigint; maxTimeoutSeconds: number; accepted: object; resource?: object };
parsePaymentRequired(base64: string): Terms | undefined;   // first supported accepts entry
type Authorization3009 = { from; to; value: bigint; validAfter: number; validBefore: number; nonce: `0x${string}` };
signPayment(key: `0x${string}`, terms: Terms, auth: Authorization3009): Promise<string>;   // base64 PAYMENT-SIGNATURE
walletAddress(key): string;
type Chain = { isUsed(q: { network; asset; payer; nonce }): Promise<boolean> };
simulatedChain(db: Db): Chain;
simulatedSettle(db, header: string, expected: { payTo; amountMicros }, now: Date): Promise<boolean>;  // verifies, marks used once
```
`validAfter` is now − 60 s. Signing and verifying use viem `signTypedData` / `verifyTypedData`.

- [ ] **Step 1: Write failing tests**
```ts
test('a signed header verifies and settles once', ...)
test.each(['amount', 'recipient'])('a tampered %s does not settle', ...)
test('an expired authorization does not settle', ...)
test.each([...])('refuses %s', ...)   // version 1, scheme upto, unknown network, unknown token, other assetTransferMethod,
                                      // amounts '0' '-1' '1.5' '1e6' and 40 digits, bad base64, bad address
test('the signing domain comes from our list, not the terms', ...)   // extra.name 'Evil'
test('picks the first supported entry', ...)
```
- [ ] **Step 2:** Run the package tests. Expected: FAIL.
- [ ] **Step 3: Implement** against the field shapes in the x402 v2 specification linked from the design.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: x402 terms, signing and simulated chain`

### Task 3: Share agent authentication

**Files:**
- Create: `packages/request-auth/{package.json,tsconfig.json,src/index.ts}`
- Modify: `apps/intent-gatekeeper/src/{app,auth,read,decide,clear,context}.ts`

**Interfaces — Produces:** `authenticate(deps: {db; now?}, request: {headers, method, url, rawBody?}): Promise<Actor>`, `type Actor`, `class HttpError` — moved unchanged from the gatekeeper.

- [ ] **Step 1:** Move the code. No behaviour change, so the gatekeeper's existing tests are the test.
- [ ] **Step 2:** `pnpm test && pnpm typecheck`. Expected: all PASS with no test edited except import paths.
- [ ] **Step 3: Commit message:** `refactor: share request authentication`

### Task 4: Payment service

**Files:**
- Create: `apps/payment-service/{package.json,tsconfig.json,vitest.config.ts,src/{app.ts,pay.ts,server.ts},test/{global-setup.ts,helpers.ts,pay.test.ts,seller.ts}}`

**Interfaces — Consumes:** Tasks 1–3. **Produces:**
- `buildApp({db, ledger, walletKey, now?})`; port 4004; env `DATABASE_URL`, `WALLET_PRIVATE_KEY`.
- `POST /v1/payments` `{idempotencyKey, mandateId, paymentRequired}` → 200 `{paymentId, state, reasons, paymentSignature?}`; 400 unusable terms; 401; 409 same key with different body, or still in progress.

Order: parse terms; insert `RECEIVED` (nonce and `validBefore` fixed here); refuse over the ceiling; `reserveMicroHold` with `firstTimeMerchant` = no `PAID` row from this org to `payTo`; sign; `update … set state='SIGNED', header, holdId where state='RECEIVED'`; return the header only if a row changed, otherwise release the hold. Refusals set `REFUSED` with reasons (`OVER_CEILING`, `NEEDS_APPROVAL`, or the ledger's). The mandate must be this agent's (`MANDATE_NOT_FOUND`).

- [ ] **Step 1: Write failing tests** (each checks balances against entry totals). `seller.ts` answers 402 and settles with `simulatedSettle`.
```ts
test('pays: a header the seller accepts, and a hold for the amount', ...)
test.each([...])('refuses %s with no hold and no header', ...)  // ceiling, mandate limits, allowlist without allow_micro,
                                                               // first-time seller, another agent's mandate, no credit
test('a listed or already paid seller is not first-time', ...)
test('the same key returns the same header; other terms are 409', ...)
test('20 concurrent copies: one hold, one header', ...)
test('concurrent payments cannot pass the daily limit', ...)
test.each(['the reserve throws', 'signing fails', 'the final update throws'])('%s: no header, and no hold without a RECEIVED row', ...)
test('nothing secret is logged when the database fails', ...)
```
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement.** A failure after the insert leaves `RECEIVED` for the job; release the hold first if one was made.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit message:** `feat: x402 payment service`

### Task 5: Billing and freeing, schedule, docs

**Files:**
- Create: `temporal/workflows/src/payments.ts`, `test/payments.test.ts`
- Modify: `temporal/workflows/src/{sweep.ts,activities.ts,workflows.ts,schedule.ts,worker.ts}`, its tests, `.env.example`, `README.md`, `CLAUDE.md`

**Interfaces — Produces:** `resolvePayments({db, ledger, chain, now?}): Promise<{paid; freed; failed}>`; workflow `paymentsWorkflow` on schedule `vouch-payments`, every minute, overlap `SKIP`.

For `SIGNED`: used → `captureHold`, then `PAID`; unused and past `validBefore` + 60 s → release, then `FREED`; a chain error changes nothing. For `RECEIVED` older than 5 minutes: move to `FREED` (conditional), then release the hold found by `findOperation('x402:{id}')`. The existing sweep's seven-day step skips holds of `RECEIVED` or `SIGNED` payments, and also releases open holds of `FREED` or `REFUSED` payments.

- [ ] **Step 1: Write failing tests**
```ts
test('a used payment is billed once, even run twice or concurrently', ...)
test('an unused one is freed only after expiry plus a minute', ...)
test('settled in the last second is billed', ...)
test('chain unavailable frees nothing and the rest continue', ...)
test('a crash after capture bills once', ...)
test('a stale RECEIVED payment is freed, and its late request gets no signature', ...)
test('the seven-day sweep leaves an open payment hold alone and frees a freed one', ...)
test('the payments workflow runs and its schedule is created once', ...)
```
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement.** One failing payment does not stop the others.
- [ ] **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Document** the endpoint, `WALLET_PRIVATE_KEY`, the simulated chain, that payment terms are agent-supplied, and mark `apps/payment-service` and `packages/request-auth` in `CLAUDE.md`.
- [ ] **Step 6: Commit message:** `feat: bill or free x402 payments, and docs`
