# Phase 5b (Watch) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The console shows live activity with decision times, the ledger with a credit-use chart, and an evidence page for any purchase request.

**Architecture:** The services only gain two things: a required `reason` on purchase requests, and timing rows written beside the decision. Everything else is reads in `apps/api-gateway` over what is already stored, pushed to the console with server-sent events.

**Tech Stack:** TypeScript ESM strict, Fastify 5, Drizzle, PostgreSQL, Next.js 16.5 / React 19 / Tailwind 4, Vitest 5, Playwright 1.66.1. No new libraries.

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase5b-watch-design.md`. Read it with this plan.

## Global Constraints

- **Never `git commit`, `push`, create or switch branches.** Work on `main` as it is. Where a skill says commit or branch, skip it; the user gets one commit message at the end.
- Money is `bigint` micro-dollars; decimal strings in JSON; no floating point (chart pixel positions excepted).
- Ledger tests run against real PostgreSQL. No database mocks.
- `reason`: 1 to 500 characters. All free text refuses card numbers and `tok_[0-9a-f]{64}`.
- Never in a response or file: card tokens, raw issuer payloads, payment headers, session or registration data. Gateway reads name their columns; never `select()` a whole row of `virtual_cards`, `card_transactions`, `card_events` or `payments`.
- "Own" means `mandates.id`, `org_id`, `agent_id` match the row and `principal_key_id` is the session's. Anything else is 404 or absent.
- A card event belongs to a purchase through `payload->>'card_token' = virtual_cards.token` and its provider, joined in SQL. Never through `authorization_id`.
- Card authorization gets no slower and no less safe: timing writes use their own pool, are never awaited, and are dropped when busy.
- Before editing `apps/web-console`, read the relevant guide in `node_modules/next/dist/docs/` (its `AGENTS.md`).
- No test calls the Anthropic API. Never run docker commands.

**Services for tests** (stop them when done):

```bash
S=/private/tmp/claude-502/s/627736835857/scratchpad
/opt/homebrew/opt/postgresql@15/bin/pg_ctl -D $S/pg15 -l $S/pg.log -o "-p 54329 -c max_connections=300 -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -w start
redis-server --port 63799 --bind 127.0.0.1 --save '' --appendonly no --daemonize yes --dir $S --pidfile $S/redis.pid --logfile $S/redis.log
# stop: /opt/homebrew/opt/postgresql@15/bin/pg_ctl -D $S/pg15 stop; redis-cli -p 63799 shutdown nosave
```

If `$S/pg15` is gone (scratchpad cleaned), `initdb` it again with user `vouch_owner` and database `vouchcard` as `packages/db/src/testing.ts` expects.

## Review Focus

1. A request stored before this phase (no `reason`): the approval card and evidence page say none was given, and its signatures still verify. (Task 5)
2. A second principal in the same organization: no activity, evidence or ledger link for the first one's purchases. (Tasks 3, 4, 5)
3. An organization with no credit line or no history: Ledger shows an empty state, not a 500. (Task 4)
4. A session that ends while the stream is open: the stream closes and nothing more is sent. (Task 3)
5. Ledger transactions sharing one timestamp across a page boundary: none skipped or repeated. (Task 4)

---

### Task 1: The agent's reason, and no card tokens in free text

**Files:**
- Modify: `apps/intent-gatekeeper/src/schema.ts`, `src/clear.ts`
- Modify: `apps/mcp-server/src/app.ts`
- Modify: `apps/web-console/app/page.tsx`
- Modify (senders of clear requests, add `reason: 'Needed for the office'`): `apps/intent-gatekeeper/test/helpers.ts`, `apps/api-gateway/test/world.ts`, `apps/web-console/test/browser.test.ts`, `apps/enclave-proxy/test/helpers.ts`, `apps/mcp-server/test/{tools,demo,checkout}.test.ts`
- Test: `apps/intent-gatekeeper/test/clear.test.ts`, `apps/mcp-server/test/tools.test.ts`

**Interfaces:**
- Produces: `ClearRequest.reason: string`. Stored requests from before have none, so every reader types it `reason?: string`.

- [ ] **Step 1: Failing tests** in `clear.test.ts`:
  - `a request without a reason is refused`: omit `reason` → 400; `''` and 501 characters → 400.
  - `a card token anywhere in free text is refused`: `tok_` + 64 `a`s as `reason`, `traceId`, a line description, `merchant.url`, `invoiceHash` → 400 each.
  - `a retry that only rewords the reason is the same request`: same `idempotencyKey`, different `reason` → 200, same `clearanceId`, stored `request.reason` is the first; a different `total` still → 422.
  - `the verifier is not told the reason`: the fake verifier's input, JSON-stringified, does not contain a marker put in `reason`.
  - `an approval covers the reason`: the owner view's `requestHash` equals `hashRequest(view.request)` and `view.request.reason` is present.
- [ ] **Step 2:** `pnpm --filter @vouchcard/intent-gatekeeper test` → the new tests fail.
- [ ] **Step 3: Implement.** `reason: text(500)`; the token refinement goes in `text()` and on `invoiceHash`. In `clear()`, compare `hashRequest` of both requests with `reason` removed; `requestHash` still stores the full hash. MCP: `reason: z.string().min(1).max(500).describe('Why you are buying this, in your own words. Your principal reads it.')`, passed through with `...rest`. Approval card: `The agent says: {printable(item.request.reason)}`, or `The agent gave no reason.`
- [ ] **Step 4:** Add `reason` to the senders listed above. Run `pnpm exec turbo run test typecheck --concurrency=1 --force` → all pass.

---

### Task 2: Decision timings and indexes

**Files:**
- Modify: `packages/db/src/schema.ts`, `src/index.ts`
- Create: `packages/db/src/timings.ts`, `drizzle/0020_*.sql` (`pnpm --filter @vouchcard/db generate`), `drizzle/0021_timing_grants.sql` (hand-written, added to `drizzle/meta/_journal.json` as `0016_refusal_grants` is)
- Modify: `apps/intent-gatekeeper/src/{context,clear,server}.ts`, `apps/jit-auth-engine/src/{authorize,app,server}.ts`
- Test: `apps/intent-gatekeeper/test/timings.test.ts`, `apps/jit-auth-engine/test/timings.test.ts`

**Interfaces:**
- Produces:
  - Table `decisionTimings` (`decision_timings`): `id`, `orgId uuid`, `kind 'CLEARANCE'|'AUTHORIZATION'`, `ref text` (clearance id or issuer transaction id), `clearanceId uuid`, `outcome 'ANSWERED'|'TIMED_OUT'`, `ms integer`, `createdAt`. Unique `(kind, ref)`. No foreign keys. `GRANT SELECT, INSERT ... TO vouch_app`.
  - `export type Timing = Omit<typeof decisionTimings.$inferInsert, 'id' | 'createdAt'>`
  - `export type Recorder = (timing: () => Promise<Timing | undefined>) => void`
  - `export function timingRecorder(db: Db, slots = 2): Recorder`: returns at once; drops the call when `slots` are in flight; `onConflictDoNothing`; logs a failure's name only.
  - Both services' `Deps` gain `timings?: Recorder`.
- Indexes `(org_id, created_at)` on `intent_clearances`, `card_transactions`, `authorization_refusals`, `card_events`, `payments`, `decision_timings`; `(org_id, created_at, id)` on `ledger_transactions`; `(clearance_id)` on `card_transactions`.

- [ ] **Step 1: Failing tests.** Records arrive after the answer, so poll for the row (`vi.waitFor`).
  - Gatekeeper: one `CLEARANCE` row per request, `ref === clearanceId === answer.clearanceId`, `outcome 'ANSWERED'`, `ms >= 0`; a replay adds none; a verifier that takes 50 ms gives `ms >= 50`; a `PENDING_APPROVAL` answer is timed once and approving adds nothing.
  - JIT: an approval and a decline each give an `AUTHORIZATION` row with `ref` = transaction id and the card's `clearanceId`; a redelivery adds none; an unknown card gives none; `deadlineMs: 1` with a slowed `store.getDecision` gives `outcome 'TIMED_OUT'`.
  - JIT `a failing or hanging timing write changes nothing`: with a recorder over a db whose insert throws → `APPROVED`; with a recorder over a pool locked out by `LOCK TABLE decision_timings` held on an admin connection, send 30 authorizations → all `APPROVED`.
  - `timingRecorder(db, 1)`: while one callback is unresolved, a second callback is never called.
- [ ] **Step 2:** `pnpm --filter @vouchcard/jit-auth-engine test` and the gatekeeper's → fail.
- [ ] **Step 3: Implement.** Gatekeeper: time inside `clear()`, record only on the branch that created the row. JIT: time in `app.ts` from the handler's start; for a parsed authorization, the callback looks the card up by token (on the recorder's db, not the webhook's) and returns `undefined` if unknown; `TIMED_OUT` when `reasons` includes `TIMEOUT`. Both `server.ts`: `timingRecorder(createDb(url, 2, { connectionTimeoutMillis: 500, statement_timeout: 500, lock_timeout: 500 }).db)`.
- [ ] **Step 4:** Run both packages' tests and `pnpm --filter @vouchcard/db test` → pass, including `latency.test.ts`.

---

### Task 3: Gateway activity and its stream

**Files:**
- Create: `apps/api-gateway/src/{activity,stream,scrub}.ts`
- Modify: `apps/api-gateway/src/{app,context,server}.ts`, `package.json` (devDependencies `@vouchcard/jit-auth-engine`, `@vouchcard/settlement-service`, `@vouchcard/rail-adapters`)
- Modify: `apps/api-gateway/test/world.ts`
- Test: `apps/api-gateway/test/activity.test.ts`

**Interfaces:**
- Produces:
  - `type ActivityItem = { id: string; at: string; kind: 'PURCHASE'|'AUTHORIZATION'|'CAPTURE'|'REVERSAL'|'REFUND'|'MICRO_PAYMENT'; outcome: string; reasons: string[]; merchant: string; amount: string | null; ms: number | null; clearanceId: string | null }`
  - `type CardTimes = { median: number | null; p99: number | null; count: number }` (own authorizations, last 24 h, `percentile_disc`)
  - `activity(deps, session): Promise<ActivityItem[]>` (newest 100 by `at`, then `id`), `cardTimes(deps, session)`, `activityVersion(deps, session): Promise<string>`
  - `GET /v1/activity` → `{ items, times }`; `GET /v1/activity/stream` → `text/event-stream`, each message `data:` the same JSON
  - `scrub(json: string): string` replaces `tok_[0-9a-f]{64}` with `tok_…`; used by an `onSend` hook and by the stream
  - `GatewayDeps.streamEveryMs?: number` (default 1000)
  - Test helper `charges(w, clearance)` in `world.ts`: `auth(dollars)`, `capture(authorizationId, dollars)`, `reversal(authorizationId)`, `refund(dollars)`, sent as signed webhooks to the real JIT and settlement apps with the card token from the clearance answer. `ask` also returns `cardToken`.

**Items:** `purchase:<clearanceId>` (status, with `EXPIRED` derived from `expires_at`; no write). `auth:<txId>` from `card_transactions` where `fingerprint <> 'closed'` (`APPROVED`/`DECLINED`/`PENDING`), else from `authorization_refusals` (`DECLINED`), else from a `TIMED_OUT` timing (`TIMED_OUT`, `merchant` = the clearance's). `event:<id>` from `card_events` (`outcome ?? 'PENDING'`, `reasons` = flags, `merchant` = the clearance's). `payment:<id>` from `payments` (`state`, `merchant` = `pay_to`, `clearanceId` null).

**Version:** one SQL statement returning `md5(string_agg(...))` over `(id, status)` of the newest 100 rows of each source, by the same ownership joins, plus the newest 100 timing refs. Reads no JSON columns. Includes the derived expiry.

- [ ] **Step 1: Failing tests:**
  - `a purchase and what followed are listed newest first`: auto-approve $40, auth, capture → kinds `['CAPTURE','AUTHORIZATION','PURCHASE']`, amounts in micros, `ms` a number on the last two and `null` on the capture, one `clearanceId` throughout.
  - `refused, timed-out and micro-payment items appear`: over-maximum auth → `DECLINED` with `OVER_MAXIMUM`; a timing row alone → `TIMED_OUT`; a `payments` row in `REFUSED`.
  - `settlement's closing rows are not listed`: a capture naming an unseen authorization id → no `AUTHORIZATION` item.
  - `a capture naming another card's authorization is listed under its own purchase`.
  - `another principal and another organization see none of it`.
  - `no response holds a card token, payment header or raw payload`: with all present, including a token written into a merchant descriptor, `res.body` does not contain the token, the header string or `card_token`.
  - `card times are the principal's own`.
  - Stream (over `app.listen`, `streamEveryMs: 20`): first message arrives; a new purchase sends another; an approval (status change only) sends another; no change sends none; no session → 401; after sign-out the body ends; `app.close()` resolves with a stream open; another principal's purchase sends nothing.
- [ ] **Step 2:** `pnpm --filter @vouchcard/api-gateway test` → fails.
- [ ] **Step 3: Implement.** Stream: `requireSession` before `reply.hijack()`; headers `content-type: text/event-stream`, `cache-control: no-cache, no-transform`; a non-overlapping loop that rechecks the session each tick, compares the version, sends on change and a `:` comment line every 10 s otherwise; ends on session loss, client close, or `preClose`. A failed read ends the stream. `server.ts`: `createDb(url, 10, { statement_timeout: 5000 })`.
- [ ] **Step 4:** Tests pass; `typecheck` passes.

---

### Task 4: Gateway ledger and history

**Files:**
- Create: `apps/api-gateway/src/ledger.ts`
- Modify: `apps/api-gateway/src/app.ts`, `package.json` (`@vouchcard/statements`), `packages/statements/src/index.ts` (export `describe`), `apps/ledger-service/src/index.ts` (export `effect`)
- Test: `apps/api-gateway/test/ledger.test.ts`

**Interfaces:**
- Produces:
  - `type LedgerItem = { id: string; at: string; type: string; status: 'POSTED'|'REJECTED'; amount: string; reasons: string[]; flags: string[]; description: string | null; entries: { account: string; direction: 'DEBIT'|'CREDIT'; amount: string }[]; clearanceId: string | null }`
  - `ledgerItems(deps, session, ids: string[]): Promise<LedgerItem[]>`, newest first (Task 5 uses it)
  - `GET /v1/ledger?before=<id>` → `{ items, next: string | null }`, 50 a page, ordered `(created_at, id)` descending, compared in SQL at full precision (select the cursor row's values in a subquery, not through a JS `Date`)
  - `GET /v1/ledger/history?days=30|90` → `{ points: { date: string; limit: string; available: string; held: string; receivable: string }[] }`, one per UTC day end, the last one now

`description` is `describe()`'s only for kinds `CARD`, `X402`, `REFUND`, `REPAYMENT`; otherwise null. `clearanceId` comes from the hold, else the card event's card, else `card_ref`, and only when the principal's own.

History: one query over entries grouped by account, direction and `case when created_at < from then null else date_trunc('day', created_at, 'UTC') end`, then accumulated with `effect`. No credit line → `points: []`.

- [ ] **Step 1: Failing tests:**
  - `each transaction shows both sides`: a hold and capture → debits equal credits on every posted item; a refused hold has `status 'REJECTED'`, `entries: []`, its reasons.
  - `the last point equals the balances`: after hold, partial capture, release, refund and `repay`, last point equals `GET /v1/overview`; `days=30` gives 30 points, `days=7` → 400.
  - `pages neither skip nor repeat`: 120 transactions, 60 of them given one `created_at` by being written in one test loop with a fixed ledger clock or, if `created_at` cannot be fixed, by an admin-connection insert → three pages, 120 distinct ids.
  - `the line is shared, the links are not`: a second principal sees the same items with `clearanceId: null`.
  - `no credit line is an empty history and ledger`, status 200.
  - `before` that is not a UUID or another organization's → 404.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Run → pass; `typecheck`.

---

### Task 5: Gateway evidence

**Files:**
- Create: `apps/api-gateway/src/evidence.ts`
- Modify: `apps/api-gateway/src/app.ts`
- Test: `apps/api-gateway/test/evidence.test.ts`

**Interfaces:**
- Consumes: `ledgerItems` (Task 4), `scrub` hook (Task 3), `verifyMandate`, `verifyDecision`, `verifyPasskey`, `mandateBytes`, `decisionBytes`, `hashRequest` from `@vouchcard/mandate-dsl`.
- Produces: `GET /v1/evidence/:clearanceId` (`?download=1` adds `content-disposition: attachment; filename="vouchcard-evidence-<id>.json"`), returning:

```ts
type Proof = { signedBytes: string; signature: string | PasskeyProof; publicKeyPem: string | null; rpId?: string; origin?: string };
type Check = 'VERIFIES' | 'FAILS';
type Evidence = {
  clearanceId: string; generatedAt: string; agent: { did: string; name: string };
  mandate: { signed: object; signature: Check; matchesRecord: boolean; passkeyRemoved: boolean; proof: Proof };
  request: { body: object; hash: string; hashMatches: boolean; receivedAt: string; traceId: string };
  decision: {
    approval: 'NOT_NEEDED' | 'DENIED_BY_RULES' | 'WAITING' | 'EXPIRED_UNANSWERED' | 'APPROVED' | 'REJECTED';
    status: string; reasons: string[]; verdict: object | null; originalReasonsLost: boolean;
    signature: Check | null; proof: Proof | null;
  };
  charges: { at: string; outcome: 'APPROVED' | 'DECLINED' | 'PENDING'; reasons: string[]; amount: string; descriptor: string | null; mcc: string | null }[];
  events: { at: string; type: string; outcome: string; flags: string[]; amount: string | null; authorizationId: string | null }[];
  ledger: LedgerItem[];
};
```

**Rules:** `approval`: with `decision_signature`, `REJECTED` status → `REJECTED`, else `APPROVED`; without, `PENDING_APPROVAL` → `WAITING` or `EXPIRED_UNANSWERED` by `expires_at`, `EXPIRED` → `EXPIRED_UNANSWERED`, `DENIED` → `DENIED_BY_RULES`, else `NOT_NEEDED`. `originalReasonsLost`: signed and status `DENIED`. A signature starting `{` is a passkey proof, looked up by credential id **and** the mandate's `principal_key_id`, removed ones included; otherwise Ed25519 against `principal_keys.public_key`. `matchesRecord`: document's `mandate_id`, `agent_did`, `principal_id` equal the row's. `signedBytes` is the UTF-8 text of the bytes. `ledger`: transactions of the clearance's holds, of its card events' `ledger_tx_id`, and with `card_ref` = its card.

- [ ] **Step 1: Failing tests:**
  - `an approved purchase shows mandate, request, approval, charges, events and ledger, all verifying`.
  - `the file alone is enough to check the signatures`: from the downloaded JSON only, `verifyPasskey(Buffer.from(proof.signedBytes), proof.signature, {…proof})` is true for mandate and decision; the `content-disposition` header is set.
  - `tampering shows`: by admin connection change (a) `request.total` → `decision.signature 'FAILS'`, `hashMatches false`; (b) the mandate document's `max_per_tx` → `mandate.signature 'FAILS'`; (c) the signature itself → `'FAILS'`; the page data is still all there.
  - `each approval state`: not needed, denied by rules, waiting, expired, rejected; a recheck that fails after approval → `originalReasonsLost: true`.
  - `an Ed25519 approval verifies too`.
  - `a removed passkey still verifies and is marked removed`.
  - `a request with no reason verifies and has none` (row written as before this phase).
  - `a capture naming another card's authorization appears only on its own card's evidence`.
  - `another principal, another organization, an unknown id and a non-UUID are all 404`.
  - `no token, header or payload appears`, as in Task 3.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Run → pass; `typecheck`.

---

### Task 6: Console: activity and evidence

**Files:**
- Create: `apps/web-console/app/activity/page.tsx`, `app/evidence/[id]/page.tsx`, `components/use-activity.ts`, `lib/words.ts`
- Modify: `components/nav.tsx` (add Activity, Ledger), `app/globals.css` (print: hide the nav and buttons)
- Test: `apps/web-console/test/lib.test.ts`, `test/browser.test.ts`

**Interfaces:**
- Consumes: Task 3 and Task 5 JSON.
- Produces: `useActivity(): { items?: ActivityItem[]; times?: CardTimes; live: boolean }`; `words.ts`: `KIND`, `APPROVAL` label maps and `took(ms: number | null): string` (`''` for null, `840 ms`, `1.2 s`).

**Behavior:** `useActivity` opens `EventSource('/api/v1/activity/stream')`. On error: `live` false, show "Not live. Reconnecting…", call `api('/v1/me')` (401 → sign-in), and if the source closed, open a new one after 3 s. Rows link to `/evidence/<clearanceId>` when there is one. Above the list: "Card decisions, last 24 hours: typical X, slowest 1% over Y" (nothing when `count` is 0). Evidence page: the four sections of the spec; each check says "Signature verifies" or "SIGNATURE DOES NOT VERIFY"; no approval → "Not signed by a person: the agent's own request signature is not kept."; reason under "The agent says"; "Download" links to `/api/v1/evidence/<id>?download=1`; "Print". All agent and merchant text goes through `printable`.

- [ ] **Step 1: Failing tests.** `lib.test.ts`: `took(null) === ''`, `took(840) === '840 ms'`, `took(1234) === '1.2 s'`. `browser.test.ts`:
  - `activity updates without a reload`: open Activity, then a new request from the agent → its merchant appears within 10 s with no `page.reload()`.
  - `it stays live through an idle half minute`: wait 35 s, ask again → appears, and "Not live" never showed.
  - `an evidence page opens and downloads`: click the row → "The agent says", "Signature verifies"; `page.waitForEvent('download')` on Download gives JSON whose `clearanceId` matches.
- [ ] **Step 2:** `pnpm --filter @vouchcard/web-console test` → fails. **Step 3:** Implement. **Step 4:** pass; `typecheck`. If the stream is buffered or cut by Next's `/api` forwarding, replace that one path with a route handler that pipes the gateway's response, and keep the tests.

---

### Task 7: Console: ledger

**Files:**
- Create: `apps/web-console/app/ledger/page.tsx`, `lib/chart.ts`
- Test: `apps/web-console/test/lib.test.ts`, `test/browser.test.ts`

**Interfaces:**
- Produces: `chartLines(points: Point[], width: number, height: number): { key: 'available'|'held'|'receivable'; path: string }[]`, sharing one y-scale from 0 to the largest `limit`; micro strings are converted to `Number` only for pixel positions.

**Behavior:** SVG with three lines told apart by dash pattern as well as color, a text legend, 30/90-day buttons, "Show as table". Below, transactions with their entries, reasons and flags, "Older" button, link to evidence when `clearanceId`. Loaded once and on demand, never polled. Empty: "No credit activity yet."

- [ ] **Step 1: Failing tests.** `chartLines`: two points, limit `100000000`, available `100000000` then `50000000`, width 100, height 10 → available path `M0 0L100 5`, held `M0 10L100 10`; `[]` → `[]`; a zero limit gives no `NaN`. Browser: `the ledger shows the chart, both sides of an entry, and links to evidence`.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** pass; `typecheck`.

---

## Final verification

- `pnpm exec turbo run test typecheck --concurrency=1 --force` → exit 0.
- Real processes (gatekeeper, JIT, settlement, gateway, console, `setup:local` database) with a Playwright virtual authenticator: approve a purchase, charge and capture it with the card simulator, see all three on Activity without reloading, open its evidence, open Ledger. No browser console errors; screenshot each page and look at it. Stop everything started.
- `git status` shows only intended files; give the user the commit message.
