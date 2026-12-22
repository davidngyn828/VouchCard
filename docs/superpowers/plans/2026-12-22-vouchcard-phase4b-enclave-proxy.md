# Phase 4 part 2: Enclave Proxy and Checkout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pay a cleared purchase at a listed shop without the agent ever seeing a card number.

**Architecture:** A separate `enclave-proxy` process takes agent-signed requests and pays with its own Chromium (or by sending the card token). A `card-simulator` issues in-memory test cards and drives the existing authorization and capture webhooks. The proxy answers only from database records.

**Tech Stack:** TypeScript (ESM, strict), Fastify, Zod 4, Drizzle, PostgreSQL, Redis, Playwright 1.66.1 (Chromium), Vitest 5, MCP server 2.6.0.

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase4b-enclave-proxy-design.md`

## Global Constraints

- Never `git commit`, `push`, create or switch branches. Work on `main`, uncommitted; give the user the commit message at the end. There are no commit steps.
- Money is `bigint` micro-dollars; decimal micro strings in JSON; no floating point. USD only.
- A card number or security code never appears in anything the agent can read, in any log, in the database or in Redis.
- Text from a shop's page never reaches a result. Results are `{status, reasons?}` with `status` one of `paid | declined | not_attempted | unknown` and fixed reason codes.
- Browser and network errors are never logged or returned: they can quote what was typed.
- Ledger tests use real PostgreSQL and Redis. No database mocks. No test calls the Anthropic API.
- Ports: proxy 4007, card simulator 4008, demo shop 4009. All bind 127.0.0.1.
- Migrations set no passwords.
- No `docker` commands. After any install, `git status --short pnpm-workspace.yaml` must show nothing; revert if it does.
- Tests need the temporary PostgreSQL (127.0.0.1:54329) and Redis (63799) running.

## Review Focus

1. A total written as `$60.00`, `1,060.00`, twice, or in another currency: refused, never misread (Task 6).
2. Addresses that only look like the listed shop (`http://127.0.0.1:4009@evil`, another port, `localhost` for `127.0.0.1`): not attempted (Task 4).
3. A shop slower than the proxy's wait: `unknown`, then `paid` on a later call, with one charge (Task 6).
4. `DEBUG=pw:api` or `PWDEBUG` in the environment, which makes the browser library print typed values: the proxy refuses to start (Task 4).
5. The capture cannot be delivered after an approval: the charge still answers approved and the capture is retried (Task 2).

---

### Task 1: Record refused charges

**Files:**
- Modify: `packages/db/src/schema.ts`, `apps/jit-auth-engine/src/authorize.ts`
- Create: `packages/db/drizzle/0015_*.sql` (generated), `packages/db/drizzle/0016_refusal_grants.sql`
- Test: `apps/jit-auth-engine/test/refusals.test.ts`

**Interfaces:**
- Produces: `authorizationRefusals` exported from `@vouchcard/db`: `id, orgId, cardId (FK virtualCards), clearanceId (FK intentClearances), issuerProvider text, issuerTxId text, reasons text[], amountMicros, createdAt`; unique `(issuerProvider, issuerTxId)`.

- [ ] **Step 1: Write the failing tests** (use `world()` from `./helpers`; rows are written after the answer, so read with `expect.poll`)

```ts
test.each([
  ['OVER_MAXIMUM', (w, c) => w.payload(c.token, 41300)],
  ['MERCHANT_MISMATCH', (w, c) => w.payload(c.token, 100, { merchant: { descriptor: 'OTHER SHOP', mcc: '5734' } })],
])('%s is recorded against the clearance', async (reason, body) => {
  // answer is DECLINED [reason]; one refusal row {clearanceId, reasons: [reason]}; no card_transactions row
});
test('NO_UNLOCK, CARD_CLOSED, UNLOCK_CLAIMED and an early TIMEOUT are recorded too', ...);
test('a redelivery adds no second row, and an unknown card records nothing', ...);
test('a failure to record changes neither the answer nor its reasons', ...); // db whose insert into authorizationRefusals throws
test('a capture after a refused authorization settles as it did before', ...); // in apps/settlement-service/test/early.test.ts style; assert the same outcome and flags as without the row
```

The last test goes in `apps/settlement-service/test/early.test.ts`.

- [ ] **Step 2:** `pnpm --filter @vouchcard/jit-auth-engine test` — FAIL: `authorizationRefusals` is not exported.
- [ ] **Step 3: Implement.** Schema, then `pnpm --filter @vouchcard/db exec drizzle-kit generate`, then `drizzle-kit generate --custom --name refusal_grants` containing `GRANT SELECT, INSERT ON authorization_refusals TO vouch_app;`. In `authorize.ts`, `recordRefusal(deps, payload, reasons: string[]): Promise<void>` finds the card by token and inserts with `onConflictDoNothing`. Call it as `void quietly(...)` from the refusals made before the transaction row exists (including the `TIMEOUT` returns inside `decide`), never awaited: a slow write must not turn a reason into `TIMEOUT`. Cached and replayed decisions record nothing.
- [ ] **Step 4:** `pnpm --filter @vouchcard/db test && pnpm --filter @vouchcard/jit-auth-engine test && pnpm --filter @vouchcard/settlement-service test` — PASS.

### Task 2: Card simulator

**Files:**
- Create: `apps/card-simulator/{package.json,tsconfig.json,vitest.config.ts}`, `src/{cards.ts,app.ts,server.ts}`, `test/{global-setup.ts,helpers.ts,charge.test.ts}`

**Interfaces:**
- Produces: `type Card = { number: string; expiry: string /* MM/YY */; cvc: string }`
- Produces: `buildSimulator(options: { authUrl: string; eventsUrl: string; webhookSecret: string; revealSecret: string; cvc?: () => string; fetch?: typeof fetch }): FastifyInstance`
- `POST /cards` `{cardToken}` with `authorization: Bearer <revealSecret>` returns a `Card`.
- `POST /charges` `{card: Card, amountCents, merchant: {descriptor, mcc}}` or `{cardToken, amountCents, merchant}` returns `{result: 'APPROVED'|'DECLINED', reasons: string[]}`.
- Package name `@vouchcard/card-simulator`, `exports`: `"."` → `src/app.ts`.

- [ ] **Step 1: Write the failing tests.** `helpers.ts` starts the real jit and settlement apps on port 0 and creates a cleared purchase as `apps/jit-auth-engine/test/helpers.ts` `cleared()` does.

```ts
test('a number is issued once per token, is Luhn-valid and starts 999999', ...); // same token twice => same card; /^999999\d{10}$/
test('without the reveal secret nothing is revealed', ...); // 401 for none and wrong
test('charging the number lands on the ledger', ...); // APPROVED; card_transactions AUTHORIZED; hold captured
test('charging the token does the same', ...);
test('a wrong number, expiry or code is declined without a webhook', ...); // DECLINED ['UNKNOWN_CARD'], no rows
test('the webhook decides: over the maximum is declined with its reason', ...); // ['OVER_MAXIMUM']
test('a capture that cannot be delivered is retried and the charge stays approved', ...); // fetch fails the first 2 capture posts
test('no log line and no database row holds the number', ...);
```

- [ ] **Step 2:** `pnpm install && pnpm --filter @vouchcard/card-simulator test` — FAIL: cannot resolve `../src/app`.
- [ ] **Step 3: Implement.** Cards live in a `Map` only. Compare the bearer secret with `timingSafeEqual`. Webhooks are signed with `signWebhook`; capture body `{type:'capture', event_id, card_token, amount_cents, authorization_id}`, up to 3 attempts with the same `event_id`. Request bodies are never logged. `server.ts` reads `WEBHOOK_SECRET`, `CARD_REVEAL_SECRET`, `AUTH_URL` (default `http://127.0.0.1:4002`), `EVENTS_URL` (default `http://127.0.0.1:4003`).
- [ ] **Step 4:** same command — PASS; `pnpm --filter @vouchcard/card-simulator typecheck` — no errors.

### Task 3: Mock shop

**Files:**
- Create: `apps/card-simulator/src/shop.ts`, `demo/serve-shop.ts`, `test/shop.test.ts`; add export `"./shop"` and script `demo:shop`.

**Interfaces:**
- Consumes: `POST /charges` from Task 2.
- Produces: `buildShop(options: { chargeUrl: string; name?: string; mcc?: string }): FastifyInstance` (defaults `ACME SUPPLIES`, `5734`).
- `GET /checkout?total=60.00`: `itemprop="totalPrice" content="60.00"`, `itemprop="priceCurrency" content="USD"`, one form posting to `/checkout/pay` with `autocomplete` `cc-number`, `cc-exp`, `cc-csc` and a submit button.
- `POST /token-checkout?total=60.00` with `{cardToken}`.

- [ ] **Step 1: Failing tests:** the page carries exactly that markup; posting the form and posting a token each charge 6000 cents; a `total` that is not `\d{1,7}\.\d{2}` answers 400 and charges nothing.
- [ ] **Step 2:** run — FAIL: cannot resolve `../src/shop`.
- [ ] **Step 3: Implement** (add a form-urlencoded body parser; escape everything placed in HTML).
- [ ] **Step 4:** run and typecheck — PASS.

### Task 4: Proxy service and tokenized checkout

**Files:**
- Create: `apps/enclave-proxy/{package.json,tsconfig.json,vitest.config.ts}`, `src/{config.ts,records.ts,checkout.ts,token.ts,app.ts,server.ts}`, `test/{global-setup.ts,helpers.ts,config.test.ts,token.test.ts}`

**Interfaces:**
- Consumes: `authorizationRefusals` (Task 1), `buildSimulator`, `buildShop`, `Card`.
- Produces: `loadConfig(env): { shops: string[]; processors: string[]; issuerUrl: string; revealSecret: string; databaseUrl: string; redisUrl: string }` from `PROXY_SHOPS`, `PROXY_PROCESSORS` (comma-separated origins), `CARD_ISSUER_URL`, `CARD_REVEAL_SECRET`, `DATABASE_URL`, `REDIS_URL`.
- Produces: `type Result = { status: 'paid'|'declined'|'not_attempted'|'unknown'; reasons?: string[] }`
- Produces: `recorded(db, clearanceId): Promise<Result | undefined>`: an `AUTHORIZED` transaction → `paid`; else the latest refusal or `DECLINED` transaction → `declined` with its reasons; else `undefined`.
- Produces: `waitForOutcome(db, clearanceId, waitMs): Promise<Result>` (polls every 100 ms; `unknown` at the end).
- Produces: `buildApp(deps: { db; redis; store: UnlockStore; shops; processors; issuer: (cardToken: string) => Promise<Card>; browser: () => Promise<Browser>; waitMs?: number /* 10_000 */; now?: () => Date }): FastifyInstance`
- `POST /v1/checkouts` `{clearanceId, checkoutUrl, method: 'autofill'|'token'}`, agent-signed, returns `Result`. Autofill answers `not_attempted ['UNAVAILABLE']` until Task 6.

Order of checks in `checkout.ts` (each stops at the first that fails):

1. Clearance of this org and agent, else `not_attempted NO_SUCH_CLEARANCE`.
2. Already `AUTHORIZED` → `paid`.
3. Sent marker exists → the recorded outcome, else `unknown`.
4. Status `APPROVED`, not expired, card `ACTIVE`, live unlock → else the recorded outcome, else `NOT_APPROVED`, `EXPIRED` or `ALREADY_USED`.
5. Checkout origin is in `shops` → `NOT_LISTED_SHOP`.
6. It equals the origin of the cleared `request.merchant.url` → `WRONG_ORIGIN` (also when either does not parse, or carries a user name or password).
7. Redis or database failure anywhere → `UNAVAILABLE`, nothing sent.

The marker is `SET vouch:sent:<clearanceId> 1 EX 86400 NX`, set immediately before sending. Whoever does not get it answers with `waitForOutcome`, as the sender does.

- [ ] **Step 1: Failing tests.** `helpers.ts` `world()` runs the real gatekeeper (fake verifier), jit, settlement, simulator, shop and proxy on port 0; `clear(totalDollars)` asks the gatekeeper for a real clearance naming `Acme Supplies` at the shop's origin; `pay(clearanceId, path, method)` signs as the agent. It also collects every result and console line, and `leaks()` returns where the card number appears among results, console lines, every row of every public table and every `vouch:*` Redis value (hashes and strings).

```ts
// config.test.ts
test('origins must be https, or http on this machine, with no path', ...); // accepts https://shop.example, http://127.0.0.1:4009; rejects http://shop.example, https://shop.example/x, user@
test('an empty list is allowed and lists nothing', ...);
test('refuses to start when the browser library would print what it types', ...); // DEBUG=pw:api, DEBUG=*, PWDEBUG=1

// token.test.ts
test('a cleared purchase is paid and lands on the ledger', ...); // {status:'paid'}; leaks() === []
test.each(['unlisted shop', 'empty list', 'http://SHOP@evil', 'other port', 'localhost for 127.0.0.1'])('%s: not attempted, nothing sent', ...);
test('a listed shop that is not the cleared one is WRONG_ORIGIN', ...);
test("another agent's clearance, a pending one and an expired one are not attempted", ...);
test('paid again answers paid with one charge', ...);
test('over the maximum comes back declined with OVER_MAXIMUM, and a second call sends nothing', ...); // shop total above the cleared one
test('ten calls at once charge once', ...);
test('a new proxy on the same Redis does not send again', ...); // shop that swallows the request: both answers 'unknown', one request received
test('with Redis down nothing is sent', ...); // not_attempted ['UNAVAILABLE']
test('an unsigned request is refused', ...); // 401
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/enclave-proxy test` — FAIL: cannot resolve `../src/app`.
- [ ] **Step 3: Implement.** `createDb(url, 10, { options: '-c default_transaction_read_only=on' })` in `server.ts`, so the proxy cannot write. `signedJsonApp` and `authenticate` from `@vouchcard/request-auth`; strict Zod body. Token send: `POST checkoutUrl {cardToken}`, `redirect: 'error'`, 10 s timeout, response body discarded, errors swallowed; then `waitForOutcome`. The package depends on `playwright@1.66.1`.
- [ ] **Step 4:** run and typecheck — PASS.

### Task 5: Egress gate

**Files:**
- Create: `apps/enclave-proxy/src/egress.ts`
- Test: `apps/enclave-proxy/test/egress.test.ts`

**Interfaces:**
- Produces: `startEgress(): Promise<{ server: string /* http://127.0.0.1:port */; lock(origins: string[]): void; close(): Promise<void> }>`: a local HTTP forward proxy (absolute-form requests and `CONNECT`). Before `lock` it forwards everything; after it, only those origins (compared as host and port).

Browser-library request routing does not see redirects, so containment is done here.

- [ ] **Step 1: Failing tests,** with a real Chromium using `newContext({ proxy: { server }, serviceWorkers: 'block' })` against two local servers, `allowed` and `other`:

```ts
test('before the lock both are reachable, including on 127.0.0.1', ...);
test.each(['fetch', 'form post', '307 redirect after a post', 'image', 'websocket', 'connection opened before the lock'])
  ('after the lock, %s never reaches the other server', ...); // other.received stays empty
test('after the lock the allowed origin still answers', ...);
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/enclave-proxy exec playwright install chromium`, then run — FAIL: cannot resolve `../src/egress`.
- [ ] **Step 3: Implement** with `node:http` and `node:net`. Track every open upstream and tunnel with its destination; `lock` destroys the disallowed ones. Launch Chromium with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` and `--dns-prefetch-disable`. If loopback requests bypass the proxy, pass `bypass: '<-loopback>'`.
- [ ] **Step 4:** run — PASS.

### Task 6: Autofill checkout

**Files:**
- Create: `apps/enclave-proxy/src/fill.ts`
- Modify: `src/checkout.ts`, `src/server.ts`
- Test: `apps/enclave-proxy/test/autofill.test.ts`, `test/hostile.ts` (small configurable shop pages)

**Interfaces:**
- Consumes: `startEgress`, `waitForOutcome`, the marker from Task 4.
- Produces: `fillCheckout(input: { browser: Browser; url: string; shopOrigin: string; processors: string[]; maxMicros: bigint; card: () => Promise<Card>; claim: () => Promise<boolean>; settled: () => Promise<void> }): Promise<{ sent: true } | { sent: false; reason: string }>`

Sequence: new context through a new egress gate → `goto` → main frame still on the shop origin (`LEFT_THE_SHOP`) → total (`NO_TOTAL`, `TOTAL_OVER_MAXIMUM`) → all three fields in one frame whose origin is the shop or a listed processor (`MISSING_FIELDS`, `FRAME_NOT_ALLOWED`) → inside a form (`NO_FORM`) whose resolved `action` and submitter `formaction` stay on those origins (`FORM_GOES_ELSEWHERE`) → `card()` → `lock` → recheck frame origins → `claim()` (`ALREADY_SENT`, which `checkout.ts` turns into `waitForOutcome`) → fill, submit → `settled()` → close context and gate in `finally`.

The total is exactly one `[itemprop="totalPrice"]` and one `[itemprop="priceCurrency"]` in the main frame, value from `content` else text, currency `USD`, price matching `^\d{1,9}(\.\d{1,2})?$`. Anything else is `NO_TOTAL`. Any other failure before `claim` is `PAGE_FAILED`; after it, `{ sent: true }`.

- [ ] **Step 1: Failing tests:**

```ts
test('a cleared purchase is paid on the checkout page', ...); // paid; ledger captured; leaks() === []
test.each([
  ['$60.00', 'NO_TOTAL'], ['1,060.00', 'NO_TOTAL'], ['two totals', 'NO_TOTAL'], ['EUR', 'NO_TOTAL'], ['no total', 'NO_TOTAL'],
  ['total above maximum', 'TOTAL_OVER_MAXIMUM'], ['no fields', 'MISSING_FIELDS'], ['no form', 'NO_FORM'],
  ['form posts elsewhere', 'FORM_GOES_ELSEWHERE'], ['redirects off origin', 'LEFT_THE_SHOP'], ['unlisted frame', 'FRAME_NOT_ALLOWED'],
])('%s: not attempted %s, and no card is charged', ...);
test('fields in a listed processor frame are filled', ...);
test('a script that sends each keystroke elsewhere, and a 307 after submit, deliver nothing there', ...); // other.received has no card number
test('a page that echoes the number and shows instructions reaches no result and no log', ...); // result is one of the four shapes; leaks() === []
test('a browser error while typing is not logged', ...); // field replaced mid-fill; leaks() === []
test('a shop slower than the wait answers unknown, then paid, with one charge', ...); // waitMs: 200
test('two autofills at once charge once', ...);
test('if the issuer cannot be reached the clearance is not marked sent', ...); // not_attempted ['UNAVAILABLE'], then paid once it returns
```

- [ ] **Step 2:** run — FAIL: autofill answers `UNAVAILABLE`.
- [ ] **Step 3: Implement.** Fill through element handles taken during the checks. Submit by clicking the form's submit button, else `requestSubmit()`. One shared headless browser, launched on first use; no `recordVideo`, `recordHar`, tracing, screenshots or console listeners. `tsconfig.json` adds the `DOM` lib.
- [ ] **Step 4:** `pnpm --filter @vouchcard/enclave-proxy test && pnpm --filter @vouchcard/enclave-proxy typecheck` — PASS.

### Task 7: MCP tools

**Files:**
- Modify: `apps/mcp-server/src/{config.ts,vouchcard.ts,app.ts}`
- Test: `apps/mcp-server/test/{checkout.test.ts,config.test.ts,helpers.ts}`

**Interfaces:**
- Consumes: `POST /v1/checkouts`.
- Produces: `Config.proxyUrl` (`VOUCHCARD_PROXY_URL`, default `http://127.0.0.1:4007`); tools `autofill_checkout` and `execute_tokenized_checkout`, both `{clearanceId: uuid, checkoutUrl: string ≤ 2000}`.

- [ ] **Step 1: Failing tests:** each tool posts its `method` signed as the agent and returns only `status` and `reasons` even when the service answers extra fields (`cardToken`, `number`); one end-to-end token payment through the real proxy answers `{status:'paid'}`; an unreachable proxy answers `retrySafe: true` with `the checkout service could not be reached or failed; trying the same clearance again cannot pay twice`; the default URL.
- [ ] **Step 2:** `pnpm --filter @vouchcard/mcp-server test` — FAIL: unknown tool.
- [ ] **Step 3: Implement.** `call` accepts service `'proxy'` with a 30 s timeout and that message. Tool descriptions say the outcome comes from VouchCard's records and that `unknown` means check again later, not buy again.
- [ ] **Step 4:** run and typecheck — PASS.

### Task 8: Local trial and documents

**Files:**
- Modify: `apps/mcp-server/demo/setup-demo.ts`, `apps/mcp-server/README.md`, `.env.example`, `CLAUDE.md` (layout: `apps/enclave-proxy` "Pays at listed shops without showing the agent a card | Phase 4"; new row `apps/card-simulator` "Simulated card issuer and demo shop | Phase 4")
- Test: `apps/mcp-server/test/demo.test.ts`

- [ ] **Step 1: Failing test:** setup writes `proxy.env` containing `PROXY_SHOPS=http://127.0.0.1:4009` with mode 0600.
- [ ] **Step 2:** run — FAIL: no such file.
- [ ] **Step 3: Implement.** `.env.example` gains `CARD_REVEAL_SECRET=local-reveal-secret`. README: the two tools; settings `VOUCHCARD_PROXY_URL`, `PROXY_SHOPS`, `PROXY_PROCESSORS`; steps to start jit, settlement, simulator, shop and proxy; `playwright install chromium`; buy at `Acme Supplies`, `http://127.0.0.1:4009/checkout?total=20.00`; replace the line saying there is nothing to check out against; state what a listed but dishonest shop can still do (one use, up to the cleared maximum, within five minutes) and that the trial does not contain an agent with a shell.
- [ ] **Step 4:** `pnpm exec turbo run test typecheck --concurrency=1 --force` — all tasks pass.
- [ ] **Step 5: Run the trial once** with real processes and an MCP client over stdio: both tools pay; repeat answers `paid`; no service's log holds a card number (`grep -E '999999[0-9]{10}'` finds nothing).
