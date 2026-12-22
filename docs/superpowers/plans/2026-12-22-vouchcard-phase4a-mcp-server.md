# VouchCard Phase 4a: MCP Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An AI agent can see what it may spend, get a purchase cleared and pay for HTTP 402 resources through MCP tools.

**Architecture:** `apps/mcp-server` runs next to one agent over stdio, holds that agent's Ed25519 key and calls the existing gatekeeper and payment service with signed requests. The gatekeeper gains one agent-signed read for mandates and headroom. A demo folder sets up a local trial.

**Tech Stack:** TypeScript (ESM, strict), `@modelcontextprotocol/server` 2.6.0, `@modelcontextprotocol/client` 2.6.0 (tests), Zod 4, Fastify, Vitest 5, PostgreSQL, Redis.

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase4a-mcp-server-design.md`

## Global Constraints

- Never `git commit`, `push`, create or switch branches. Work on `main`, uncommitted; give the user the commit message at the end.
- Money is `bigint` micro-dollars; services exchange decimal micro strings; MCP tools show dollar strings (`"12.34"`, `"0.004"`). No floating point.
- No card token, payment signature, private key or response body in any log; none of the first three in any tool result. MCP server logs go to stderr only (stdout carries the protocol).
- The MCP server never reads the database, a principal key or the wallet key. Files under `apps/mcp-server/src` import neither `@vouchcard/db` nor `@vouchcard/ledger-service`.
- No test calls the Anthropic API. Tests use real PostgreSQL and Redis, no database mocks.
- No schema change.
- After `pnpm install`, `git status --short pnpm-workspace.yaml` must be empty (no release-age exclusions); otherwise revert it and pin an older version.
- Never run docker commands. Temporary PostgreSQL (54329) and Redis (63799) are started from the session scratchpad.

## Review Focus

- Amounts an agent is likely to type (`"$12"`, `"1,200"`, `"1e3"`, `"0.0000001"`, a number instead of a string): an error naming the field, never rounding. (Task 2)
- A service down or answering 500: the message says retrying with the same purchase identifier is safe, and nothing internal leaks. (Task 2)
- A wrong or missing key file at startup: a clear error naming the file, never its contents. (Task 2)
- A seller that stalls or never finishes its body: the call ends at the timeout, and after payment says "may be charged". (Task 3)
- Two calls at once with one purchase identifier and different addresses: one proceeds, the other is refused, one payment. (Task 3)

---

### Task 1: The agent's mandates and headroom

**Files:**
- Create: `apps/ledger-service/src/mandate-reads.ts`, `apps/intent-gatekeeper/src/mandates.ts`
- Modify: `apps/ledger-service/src/index.ts` (bind it), `apps/intent-gatekeeper/src/app.ts` (route), `apps/intent-gatekeeper/src/schema.ts`, `packages/mandate-dsl/src/money.ts`, `apps/payment-service/src/pay.ts`
- Test: `apps/intent-gatekeeper/test/mandates.test.ts`

**Interfaces:**
- Consumes: `spendFor(tx, chainId, now)`, `maxCharge`, `authenticate`, test `world()`/`call()`.
- Produces:
  - `ledger.agentMandates({ orgId, agentId }): Promise<{ available: bigint; suspended: boolean; mandates: { mandateId: string; mandate: Mandate; spentToday: bigint; spentThisMonth: bigint }[] }>`: mandates not revoked and not expired (superseded ones are revoked), read in one repeatable-read, read-only transaction.
  - `MICRO_CEILING_MICROS = 1_000_000n` in `mandate-dsl`; `payment-service` uses it for `CEILING_MICROS`.
  - `largestCartTotal(base: bigint): bigint` = `(100n * base + 99n) / 103n`, the inverse of `maxCharge`.
  - `GET /v1/mandates` (agent only; a principal gets 401) → `{ mandates: MandateView[] }`, money as micro strings:
    `mandateId, objective, maxPerTx, dailyLimit, monthlyCap, allowedMccs (array or null), blockedMccs, expiresAt, microPayments (boolean), approvalOver (string or null), approvalForNewMerchant (boolean), leftToday, leftThisMonth, largestCardTotal, largestMicroPayment`.
  - `base = max(0, min(maxPerTx, leftToday, leftThisMonth, available))`, zero when suspended; `leftToday`/`leftThisMonth` never negative; `largestMicroPayment = min(base, MICRO_CEILING_MICROS)`, zero when `allowed_mccs` is set and `allow_micro !== true`.

- [ ] **Step 1: Write the failing tests** (limits in `world`: per purchase $1000, daily $5000, monthly $9000, credit $10,000)

```ts
test('an agent reads its own live mandates and what it can still spend', ...)
  // world({ limit: 100n * USD }): leftToday usd(5000), largestCardTotal '97087379', largestMicroPayment usd(1)
test('the largest card total clears and one micro-dollar more does not', ...)
  // clear(request with total = largestCardTotal) is APPROVED; a second world, total + 1n, is DENIED with INSUFFICIENT_CREDIT
  // (build the cart with unitPrice = total in micros)
test('the same boundary under a daily limit and after spending', ...)
  // daily_limit usd(200); clear and capture nothing, ledger.reserveHold 150 → leftToday usd(50),
  // previewSpend(maxCharge(largest)) is not DENY, previewSpend(maxCharge(largest + 1n)) is DENY OVER_DAILY
test('micro figure is zero when a category list excludes micro-payments, and everything is zero when suspended', ...)
test('revoked, superseded, expired and another agent’s mandates are not listed; a principal is refused', ...)
```

- [ ] **Step 2:** Run `pnpm --filter @vouchcard/intent-gatekeeper test mandates`. Expected: FAIL (404 on `/v1/mandates`).
- [ ] **Step 3:** Implement the interfaces above.
- [ ] **Step 4:** Run `pnpm --filter @vouchcard/intent-gatekeeper test && pnpm --filter @vouchcard/payment-service test && pnpm typecheck`. Expected: PASS.

### Task 2: MCP server: mandates, headroom and clearances

**Files:**
- Create: `apps/mcp-server/{package.json,tsconfig.json,vitest.config.ts}`, `src/{money,config,vouchcard,app,server}.ts`, `test/{global-setup,helpers,money.test,config.test,tools.test}.ts`
- Modify: `apps/intent-gatekeeper/package.json` (`exports` names `./src/index.ts`, which does not exist: set `"./src/app.ts"`), `pnpm-lock.yaml`

**Interfaces:**
- Consumes: Task 1's `GET /v1/mandates`; `POST /v1/intents/clear`, `GET /v1/intents/:id`; `signRequest`.
- Produces:
  - `parseDollars(s: string): bigint` accepts `^(0|[1-9]\d{0,11})(\.\d{1,6})?$` only, throws `RangeError`; `formatDollars(micros: bigint): string` keeps at least two decimals and drops further trailing zeros.
  - `loadConfig(env): Config` with `{ orgId, agentDid, agentKeyPem, gatekeeperUrl, paymentUrl, localHosts: string[] }` from `VOUCHCARD_ORG_ID`, `VOUCHCARD_AGENT_DID`, `VOUCHCARD_AGENT_KEY_FILE`, `VOUCHCARD_GATEKEEPER_URL` (default `http://127.0.0.1:4001`), `VOUCHCARD_PAYMENT_URL` (default `http://127.0.0.1:4004`), `VOUCHCARD_LOCAL_HOSTS` (comma-separated `host:port`, default none). The key must load as an Ed25519 private key.
  - `vouchcard(config, fetch = globalThis.fetch)`: `call(service: 'gatekeeper' | 'payment', method, path, body?): Promise<unknown>`, signing exactly the bytes sent. Throws `ServiceError { retrySafe: boolean; message }`: 4xx carries the service's `error` text (`retrySafe` false, except 409 "still being processed" true); 5xx, network and timeout (10 s) give a fixed message and `retrySafe` true.
  - `buildServer(config, deps?: { fetch? }): McpServer`. Every result is one text item holding JSON; failures set `isError`.
- Tools and inputs:
  - `list_active_mandates {}` → the views without the four headroom fields, amounts in dollars.
  - `check_credit_headroom { mandateId? }` → `{ mandateId, leftToday, leftThisMonth, largestCardTotal, largestMicroPayment }[]`.
  - `request_payment_clearance { purchaseId, mandateId, merchant: {name, url}, mcc, lines: [{description, sku?, quantity, unitPrice}], tax, shipping, total, traceId, invoiceHash? }`; `purchaseId` matches `^[A-Za-z0-9._-]{1,64}$`; sent with `idempotencyKey: 'mcp:' + purchaseId`, `currency: 'USD'`.
  - `check_payment_clearance { clearanceId }` (uuid).
  - Both clearance tools build their output field by field: `{ clearanceId, status, reasons, maxAmount, expiresAt? }`. `cardToken` is never copied.
- Tool descriptions say: headroom is information only; a waiting clearance is decided by the principal outside these tools; reuse a `purchaseId` only for the same purchase.
- Tests connect a `Client` over `InMemoryTransport.createLinkedPair()` to `buildServer`, against the real gatekeeper listening on port 0 with the fake verifier.

- [ ] **Step 1: Write the failing tests**

```ts
// money.test.ts
parseDollars('12.34') === 12_340_000n; parseDollars('0.004') === 4_000n
for (const bad of ['$12', '1,200', '1e3', '0.0000001', '-1', '01', '', ' 1']) expect(() => parseDollars(bad)).toThrow()
formatDollars(12_340_000n) === '12.34'; formatDollars(4_000n) === '0.004'; formatDollars(0n) === '0.00'
// config.test.ts
'a missing or wrong key file names the file and never its contents'
// tools.test.ts
'the four tools are listed, and none can approve or change anything'   // exact names from listTools()
'mandates and headroom come back in dollars'
'a clearance is approved without its card token'                        // no result text contains 'tok_'
'the same purchaseId returns the same clearance; a different cart is an error'
'waiting for the principal, then approved, seen through check_payment_clearance'  // approve via the test principal
'another agent’s clearance is not found'
'bad amounts name the field and send nothing'                           // fetch spy: zero calls
'a service that is down or answers 500 says retrying the same purchaseId is safe'  // injected fetch
'no key, token or signature in any result or log line'                  // spy console, scan everything collected
```

- [ ] **Step 2:** `pnpm install`, then `pnpm --filter @vouchcard/mcp-server test`. Expected: FAIL (modules missing). Check the Global Constraint on `pnpm-workspace.yaml`.
- [ ] **Step 3:** Implement. `server.ts` is `serveStdio(() => buildServer(loadConfig(process.env)))`, loading the config once before serving.
- [ ] **Step 4:** `pnpm --filter @vouchcard/mcp-server test && pnpm typecheck`. Expected: PASS.

### Task 3: Paying for a resource

**Files:**
- Create: `apps/mcp-server/src/{safe-request,pay}.ts`, `apps/mcp-server/demo/seller.ts`, `test/{safe-request.test,pay.test}.ts`
- Modify: `apps/mcp-server/src/app.ts`, `package.json`, `test/helpers.ts`

**Interfaces:**
- Consumes: `POST /v1/payments` → `{ paymentId, state, reasons, paymentSignature? }`; `parsePaymentRequired`, `simulatedSettle` (`rail-adapters`); Task 2's client and money.
- Produces:
  - `safeRequest(url, { method, headers, body }, { localHosts, maxBytes = 65_536, timeoutMs = 15_000 }): Promise<{ status, headers, body: string, contentType }>` on `node:https`/`node:http`, which follow no redirects. `https` only, unless `host:port` is in `localHosts`. Otherwise refuse private, loopback, link-local, multicast and reserved IPv4 and IPv6 (including IPv4-mapped), checked in the socket's `lookup` hook so the checked address is the one connected to, and separately for IP literals (which skip `lookup`). Sends `accept-encoding: identity`. Text types only (`text/*`, `application/json`, `*+json`, `*+xml`, `application/xml`); the timeout covers the whole exchange. Throws `RefusedRequest` with a plain reason.
  - `payer(client, config): (input) => Promise<Result>`, one per server, holding `Map<purchaseId, Entry>` with `{ fingerprint, paymentRequired, signature?, amount, result?, running? }`.
  - Tool `pay_x402_resource { purchaseId, mandateId, url, method?: 'GET' | 'POST', body?: string }`.
  - `Result`: `{ status: 'free' | 'paid', amount?, httpStatus, contentType, untrustedContent }`, or `{ status: 'refused', reasons }`, or `{ status: 'failed', mayBeCharged: boolean, message }`.
  - `demo/seller.ts`: `startSeller(db, { port, priceMicros, payTo }): Promise<{ url, close() }>`; `GET`/`POST /data` answers 402 with `PAYMENT-REQUIRED`, accepts `PAYMENT-SIGNATURE` through `simulatedSettle`.
- Order, which the tests do not fully determine:
  1. A stored entry with another fingerprint (mandate, URL, method, body) is refused. A finished one returns its result. One already running is awaited, never started twice. Claim the entry before the first `await`.
  2. Request the resource. Not 402: return it as `free` (non-2xx: `failed`, `mayBeCharged: false`) and drop the entry.
  3. Keep the `PAYMENT-REQUIRED` header in the entry before calling the payment service with `idempotencyKey: 'mcp:' + purchaseId`, so a retry after a lost answer sends identical bytes. 409 for a different request: say the identifier was already used and its result is gone.
  4. `REFUSED` or `FREED`: `refused`, nothing sent to the seller.
  5. Send `PAYMENT-SIGNATURE`. A 2xx is `paid` and final. Anything else, including a second 402 or a timeout, is `failed`, `mayBeCharged: true`, and the entry keeps the signature so a retry resends the same one.
  - A body containing the header or its decoded signature is replaced: `failed`, `mayBeCharged: true`, "the seller's response was withheld".

- [ ] **Step 1: Write the failing tests** (a real seller server, the real payment service on port 0; the seller's `host:port` in `localHosts`)

```ts
// safe-request.test.ts
refuses 'http://example.com' and 'https://' 127.0.0.1, [::1], [::ffff:127.0.0.1], 10.0.0.1, 169.254.169.254, localhost
a listed host:port is allowed; another port on it is not
a redirect is returned as its status, not followed
a body over maxBytes, a binary content type, and a stalled body are refused
// pay.test.ts
'pays a 402 and returns the content and amount'                 // amount '0.004'; one payments row; seller settled once
'a free resource costs nothing'
'over $1, outside the mandate and out of credit are refused with reasons, and the seller gets no payment'
'repeating a purchaseId returns the same result without a second payment'
'ten calls at once pay once'
'the same purchaseId for another address is refused, also when concurrent'
'a lost answer from the payment service is retried with the same payment'      // injected fetch drops one reply
'a seller that errors or stalls after payment: may be charged, and a retry resends the same signature'
'a response echoing the payment header is withheld'
'no result or log line contains the payment header'
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/mcp-server test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `pnpm --filter @vouchcard/mcp-server test && pnpm typecheck`. Expected: PASS.

### Task 4: Trying it locally

**Files:**
- Create: `apps/mcp-server/demo/{setup,approve,serve-seller,passphrase}.ts`, `apps/mcp-server/README.md`, `test/demo.test.ts`
- Modify: `apps/mcp-server/package.json` (scripts `demo:setup`, `demo:seller`, `demo:approve`), `.gitignore` (`.vouchcard-demo/`), `README.md`, `.env.example`, `CLAUDE.md` (layout row: `apps/mcp-server`, Phase 4)

**Interfaces:**
- Consumes: `buildServer`, `loadConfig`, `startSeller`, `signDecision`, `GET /v1/intents/:id` (principal view: `request`, `requestHash`), `POST /v1/intents/:id/approve`.
- Produces:
  - `setupDemo({ db, ledger, dir, passphrase }): Promise<{ env: Record<string, string> }>`. Creates an organization with $1000 credit, a principal, an agent and a mandate (per purchase $200, daily $500, monthly $1000, `allow_micro: true`, approval over $50, blocked `SUGGESTED_BLOCKED_MCCS`). Writes to `dir` (`.vouchcard-demo/`): `agent-key.pem` (mode 0600), `principal-key.pem` (PKCS8 encrypted `aes-256-cbc`, mode 0600), `demo.json` (ids) and `mcp.json` (the Claude Code server entry, with `VOUCHCARD_LOCAL_HOSTS=127.0.0.1:4006`). Passphrase at least 8 characters. Refuses to overwrite an existing `dir`.
  - `decide({ gatekeeperUrl, demo, keyPem, passphrase, clearanceId, choose }): Promise<string>` where `choose(details)` returns `'APPROVE' | 'REJECT'` after seeing merchant, lines, total and maximum.
  - `askPassphrase(prompt)`: reads without echo, and refuses when stdin is not a terminal. No flag or environment variable supplies it.

- [ ] **Step 1: Write the failing tests**

```ts
'setup writes keys an MCP client can use, and the principal key will not open without the passphrase'
'approve shows the purchase and approves it; a wrong passphrase sends nothing'
'setup refuses to overwrite'
'the passphrase prompt refuses a pipe'
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/mcp-server test demo`. Expected: FAIL.
- [ ] **Step 3:** Implement. The README lists: services to start (gatekeeper with `VERIFIER=fake`, payment service with any throwaway `WALLET_PRIVATE_KEY`, never funded; the temporal worker if payments should be billed), the three scripts, `claude mcp add` with the values from `mcp.json`, and verbatim: "This trial does not contain an agent with a shell on the same machine: the local database and service secrets are within its reach. A real boundary needs the services on another machine or account."
- [ ] **Step 4:** `pnpm exec turbo run test typecheck --concurrency=1 --force`. Expected: every task successful.
- [ ] **Step 5:** Smoke the real stdio entry: run setup against the temporary database (passphrase supplied by calling `setupDemo` from a scratchpad script), start gatekeeper, payment service and seller, and drive `tsx src/server.ts` with `StdioClientTransport`: list tools, list mandates, pay the seller once. Expected: five tools, one mandate, `status: 'paid'`. Stop what was started and remove the demo directory.
