# Phase 5a: Console with Passkey Approval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner of a credit line decides waiting purchases and manages mandates in a web page, each change signed with a passkey.

**Architecture:** A Next.js console talks, through its own `/api` forwarding, to a new `api-gateway`. Mandates and approvals can carry a passkey assertion instead of an Ed25519 signature, verified synchronously by `mandate-dsl`. Decisions are verified and applied by the gatekeeper; the gateway only forwards them.

**Tech Stack:** TypeScript (ESM, strict), Fastify 5, Zod 4, Drizzle, PostgreSQL, Redis, Next.js 16, React 19, Tailwind 4, Vitest 5, Playwright 1.66.1.

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase5a-console-design.md`

## Global Constraints

- Never `git commit`, `push`, create or switch branches. Work on `main`, uncommitted; give the user the commit message at the end. There are no commit steps.
- Money is `bigint` micro-dollars; decimal micro strings in JSON; no floating point. USD only.
- ES256 passkeys only, with user verification required.
- The browser signs SHA-256 of domain-separated bytes it built itself, never bytes a server hands it as they are.
- A session only reads. Every change carries its own passkey assertion, and a request that changes something must carry the console's `Origin`.
- No service holds a key that can sign for the person.
- Text written by the agent is shown as plain text with control and direction-changing characters replaced.
- Never log or return registration codes, session tokens or card tokens.
- Ledger tests use real PostgreSQL and Redis. No database mocks. No test calls the Anthropic API.
- Ports: gateway 4010, console 3000 (`http://localhost:3000`). Bind 127.0.0.1.
- Migrations set no passwords.
- No `docker` commands. After any install, `git status --short pnpm-workspace.yaml` must show nothing; revert if it does.
- Tests need the temporary PostgreSQL (127.0.0.1:54329) and Redis (63799) running.

## Review Focus

1. An amount typed as `1,000`, `50.0000001`, `-5`, `1e3` or empty: refused with a message, never misread (Task 7).
2. A purchase decided elsewhere or expired while on screen, or a double click: one decision at most, and the page says what happened (Tasks 4, 8).
3. A cancelled Touch ID prompt: nothing is sent and the page stays usable (Task 8).
4. The console opened as `http://127.0.0.1:3000`, where passkeys cannot work: redirected to `localhost` (Task 8).
5. A session that expires while the page is open: back to sign-in, not an empty "nothing to approve" (Task 8).

---

### Task 1: Signed bytes and passkey verification

**Files:**
- Create: `packages/mandate-dsl/src/{bytes.ts,passkey.ts,testing.ts}`, `test/passkey.test.ts`
- Modify: `src/{schema.ts,signing.ts,requests.ts,evaluate.ts,index.ts}`, `package.json`

**Interfaces:**
- `bytes.ts` (browser-safe: no `node:` imports; export as `./bytes`; also export `./money` and `./schema`):
  - `mandateBytes(m: Mandate)`, `decisionBytes(d: Decision)`, `revocationBytes(mandateId: string)`, `removalBytes(credentialId: string)`, `signinBytes(nonce: string)`, `registerBytes(nonce: string)`: all `Uint8Array`
  - `requestHashOf(request: object): Promise<string>` (equals `hashRequest`)
  - `challengeFor(bytes: Uint8Array): Promise<Uint8Array>` (SHA-256, WebCrypto)
- `schema.ts`: `passkeyProofSchema` `{credentialId, authenticatorData, clientDataJSON, signature}` (base64url strings); `signedMandateSchema` is the union of `{mandate, signature}` and `{mandate, passkey}`, both strict. Types `PasskeyProof`, `SignedMandate`.
- `passkey.ts`: `type PasskeyKey = { credentialId: string; publicKeyPem: string; rpId: string; origin: string }`; `verifyPasskey(bytes: Uint8Array, proof: PasskeyProof, key: PasskeyKey): boolean`; `checkRegistration(input: { clientDataJSON: string; authenticatorData: string; publicKey: string /* SPKI, base64url */ }, expected: { bytes: Uint8Array; rpId: string; origin: string }): { publicKeyPem: string } | null`
- `verifyMandate` and `evaluateMandate` take `signer: string | PasskeyKey`. A string verifies only the `signature` form, a `PasskeyKey` only the `passkey` form. Existing callers are unchanged.
- `testing.ts` (export `./testing`): `softPasskey(options?: { rpId?: string; origin?: string })` returning `{ key: PasskeyKey; spki: string; sign(bytes, overrides?: { type?, origin?, rpId?, flags?, crossOrigin? }): PasskeyProof; registration(bytes): the input of checkRegistration }`

- [ ] **Step 1: Write the failing tests**

```ts
test('a real assertion verifies', () => expect(verifyPasskey(b, p.sign(b), p.key)).toBe(true));
test.each([{ type: 'webauthn.create' }, { origin: 'http://evil.example' }, { rpId: 'evil.example' },
  { flags: 0x01 }, { flags: 0x04 }, { crossOrigin: true }])('%o is refused', ...);
test('other bytes, another key, another credential id and garbage fields are refused, never thrown', ...);
test('a sign-in assertion does not verify as a decision or a mandate', ...); // sign(signinBytes('x'))
test('a passkey mandate is not accepted against an Ed25519 key, nor the reverse', ...);
test('a passkey-signed mandate evaluates like a signed one', ...); // decision ALLOW
test('registration accepts a matching create and refuses wrong origin, type, challenge, missing UV, non-P-256 key', ...);
test('requestHashOf equals hashRequest', ...);
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/mandate-dsl test` — FAIL: modules missing.
- [ ] **Step 3: Implement.** `signing.ts` and `requests.ts` build their bytes from `bytes.ts`, so there is one definition. Assertion: parse client data; check type, `challenge == base64url(sha256(bytes))`, origin, `crossOrigin !== true`; authenticator data is at least 37 bytes, starts with `sha256(rpId)`, flags have `0x01` and `0x04`; `crypto.verify('sha256', authData || sha256(clientDataJSON), pem, signature)`.
- [ ] **Step 4:** `pnpm --filter @vouchcard/mandate-dsl test` — PASS, existing tests unchanged.

### Task 2: Passkey tables and the gateway's database user

**Files:**
- Modify: `packages/db/src/{schema.ts,testing.ts}`, `turbo.json`, `.env.example`
- Create: `packages/db/drizzle/0018_*.sql` (generated), `0019_gateway_role.sql` (custom)
- Test: `packages/db/test/passkey-grants.test.ts`

**Interfaces:**
- `passkeys`: `id, orgId, principalKeyId (FK principalKeys), credentialId (unique), publicKey, rpId, origin, name, createdAt, removedAt`
- `registrationCodes`: `codeHash (PK), orgId, principalKeyId, expiresAt, usedAt, createdAt`
- `TEST_GATEWAY_URL` from `@vouchcard/db/testing`: env `GATEWAY_DATABASE_URL`, default `postgres://vouch_gateway:vouch_gateway_local@127.0.0.1:54329/vouchcard`; setup also sets that password.

- [ ] **Step 1: Write the failing tests**

```ts
test('the services user reads passkeys and cannot add, change or remove one', ...);
test('the services user and the proxy cannot read or write registration codes', ...);
test('the gateway adds a passkey and sets only removed_at', ...); // update of public_key is refused
test('the gateway can register a mandate through the ledger', ...);
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/db test` — FAIL.
- [ ] **Step 3: Implement.** Generate with `drizzle-kit generate`, then `--custom --name gateway_role`: create `vouch_gateway LOGIN` as `0017` does; `GRANT vouch_app TO vouch_gateway`; `GRANT SELECT ON passkeys TO vouch_app`; `GRANT INSERT, UPDATE (removed_at) ON passkeys TO vouch_gateway`; `GRANT SELECT, INSERT, UPDATE (used_at) ON registration_codes TO vouch_gateway`.
- [ ] **Step 4:** `pnpm --filter @vouchcard/db test` — PASS.

### Task 3: The ledger accepts passkey mandates and checks ownership

**Files:**
- Modify: `apps/ledger-service/src/{mandates.ts,spending.ts}`
- Test: `apps/ledger-service/test/passkey-mandates.test.ts`

**Interfaces:**
- `registerMandate` takes either signed form. A passkey must be that principal's and not removed. `supersedes` requires the same principal.
- `revokeMandate(ctx, { orgId, mandateId, principalId?: string })`: a mandate of another principal is `NotFoundError`.
- `signerFor(tx, mandateRow): Promise<string | PasskeyKey>` used by the spend check; removed passkeys still load.

- [ ] **Step 1: Write the failing tests** (rows inserted with the owner connection)

```ts
test('a passkey mandate registers, holds for a card and debits a micro-payment', ...);
test('a removed passkey cannot register, and its earlier mandate still spends', ...);
test("another principal's passkey is refused", ...);
test('another principal cannot supersede or revoke my mandate', ...); // fails today
test('a stored passkey mandate whose document was altered is denied BAD_SIGNATURE', ...);
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/ledger-service test` — FAIL.
- [ ] **Step 3: Implement** as the interfaces say.
- [ ] **Step 4:** `pnpm --filter @vouchcard/ledger-service test && pnpm --filter @vouchcard/payment-service test && pnpm --filter @vouchcard/jit-auth-engine test` — PASS.

### Task 4: Passkey decisions in the gatekeeper

**Files:**
- Modify: `apps/intent-gatekeeper/src/{decide.ts,app.ts}`
- Test: `apps/intent-gatekeeper/test/passkey-decision.test.ts`

**Interfaces:**
- `POST /v1/intents/:id/passkey-decision` `{decision: 'APPROVE'|'REJECT', passkey: PasskeyProof}` → `ClearanceView` without a card token. No other authentication.
- `decide.ts`: both routes verify, then share one `apply(deps, row, decision, signatureText)`. The passkey route stores `JSON.stringify(proof)` as `decisionSignature`.

- [ ] **Step 1: Write the failing tests**

```ts
test('approving issues the unlock and card, and the answer carries no token', ...);
test('rejecting rejects', ...);
test.each(['unknown clearance', "another principal's clearance", 'removed passkey', 'unknown credential',
  'signature for the other decision', 'a sign-in assertion', 'changed maximum'])('%s is the same 401', ...);
test('a second decision, and one after the ten minutes, is 409 and changes nothing', ...);
test('two approvals at once issue one card', ...);
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/intent-gatekeeper test` — FAIL: 404.
- [ ] **Step 3: Implement.** Find the live passkey by credential id, build the principal actor from its `principal_keys` row, reuse `findVisible`, turning its 404 into 401.
- [ ] **Step 4:** same command — PASS, `approval.test.ts` unchanged.

### Task 5: Gateway: passkeys and sessions

**Files:**
- Create: `apps/api-gateway/{package.json,tsconfig.json,vitest.config.ts}`, `src/{app.ts,server.ts,code.ts,codes.ts,session.ts,passkeys.ts}`, `test/{global-setup.ts,helpers.ts,passkeys.test.ts}`

**Interfaces:**
- Package `@vouchcard/api-gateway`, `"."` → `src/app.ts`; scripts `start`, `passkey:code`, `test`, `typecheck`.
- `buildGateway(deps: { db: Db; ledger: Ledger; redis: Redis; origin: string; gatekeeperUrl: string; fetch?: typeof fetch; now?: () => Date }): FastifyInstance`, built on `signedJsonApp()`. RP ID is the origin's hostname.
- `issueCode(db, { orgId, principalId }, now): Promise<string>`: 16 random bytes, base64url; stored as SHA-256; 10 minutes.
- `requireSession(deps, request): Promise<{ orgId, principalId, principalKeyId, credentialId }>`, 401 otherwise, and 401 once that passkey is removed. `requireOrigin(deps, request)`, 403 otherwise.
- Cookie `vouch_session`: 32 random bytes; `HttpOnly; SameSite=Strict; Path=/; Max-Age=1800`, plus `Secure` for an https origin. Redis holds only its hash, 1800 s.
- Routes: `POST /v1/register/options {code}` → `{nonce, rpId, principalId}`; `POST /v1/register {code, nonce, name, credentialId, publicKey, clientDataJSON, authenticatorData}`; `POST /v1/signin/options` → `{nonce, rpId}`; `POST /v1/signin {nonce, passkey}`; `POST /v1/signout`; `GET /v1/me`; `GET /v1/passkeys`; `POST /v1/passkeys/:credentialId/remove {passkey}`.
- Nonces live in Redis 120 s and are consumed with `GETDEL`. The code is consumed by a conditional update in the same transaction as the insert.

- [ ] **Step 1: Write the failing tests**

```ts
test('a code registers one passkey, once', ...);
test('a wrong, used or expired code is 401, and two registrations at once make one passkey', ...);
test('signing in sets a session; a reused nonce, a removed passkey and a bad assertion do not', ...);
test('a request that changes something without the console origin is 403', ...);
test('removal needs the signature of one of my passkeys and ends the removed one\'s sessions', ...);
test("I cannot see or remove another principal's passkey", ...);
test('the last passkey stays, even when two removals race', ...); // lock the principal's passkey rows FOR UPDATE
test('a removed credential id cannot be registered again', ...);
test('no log line holds a code or session token', ...);
```

- [ ] **Step 2:** `pnpm install && pnpm --filter @vouchcard/api-gateway test` — FAIL.
- [ ] **Step 3: Implement.** `server.ts` needs `GATEWAY_DATABASE_URL` and `REDIS_URL`; defaults `CONSOLE_ORIGIN=http://localhost:3000`, `GATEKEEPER_URL=http://127.0.0.1:4001`, `PORT=4010`. `code.ts` takes `--org` and `--principal`, or reads `.vouchcard-demo/demo.json` at the repo root, and prints the code.
- [ ] **Step 4:** same command — PASS.

### Task 6: Gateway: the credit line, approvals and mandates

**Files:**
- Create: `apps/api-gateway/src/{reads.ts,approvals.ts,mandates.ts}`, `test/{approvals.test.ts,mandates.test.ts}`
- Modify: `src/app.ts`

**Interfaces** (all need a session; the POSTs also the origin):
- `GET /v1/overview` → `{limit, available, held, receivable}`
- `GET /v1/approvals` → `[{clearanceId, request, maxAmount, reasons, verdict, objective, agentName, expiresAt}]`: `PENDING_APPROVAL`, not past `expiresAt`, mandates of this principal only
- `POST /v1/approvals/:id {decision, passkey}` → forwards to the gatekeeper and returns its status and body
- `GET /v1/agents` → `[{did, name, status}]`
- `GET /v1/mandates` → `[{mandate, state: 'LIVE'|'REVOKED'|'EXPIRED', spentToday?, spentThisMonth?, credentialId?, createdAt}]`, newest first, this principal's only
- `POST /v1/mandates {mandate, passkey}` → `{mandateId}`; `mandate.principal_id` must be the session's
- `POST /v1/mandates/:id/revoke {passkey}` over `revocationBytes(id)`

- [ ] **Step 1: Write the failing tests** (`approvals.test.ts` runs the real gatekeeper on port 0 with its fake verifier)

```ts
test('a waiting purchase is listed with its cart, verdict and objective', ...);
test("expired, decided and other principals' purchases are not listed", ...);
test('approving through the gateway approves, and an altered body from the gateway is refused by the gatekeeper', ...);
test('a gatekeeper that is down is 502 and the purchase stays waiting', ...);
test('a mandate is created, replaced and revoked, each only with its own passkey signature', ...);
test("another principal's mandate is neither listed, replaced nor revoked", ...);
test('an Ed25519 mandate is listed too', ...);
test('without a session every route is 401', ...);
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/api-gateway test` — FAIL.
- [ ] **Step 3: Implement.** Ledger `InvalidRequestError` → 400 with its message, `NotFoundError` → 404. Spent amounts come from `ledger.agentMandates`.
- [ ] **Step 4:** same command — PASS.

### Task 7: Console: the logic that runs in the browser

**Files:**
- Create: `apps/web-console/{package.json,tsconfig.json,vitest.config.ts,next.config.ts,postcss.config.mjs}`, `lib/{money.ts,text.ts,passkey.ts,api.ts,mandate-form.ts}`, `test/lib.test.ts`
- Modify: `.gitignore` (`.next`, `next-env.d.ts`)

**Interfaces:**
- `toMicros(dollars: string): string | null` accepts `^\d{1,12}(\.\d{1,6})?$` only; `toDollars(micros: string): string` shows at least two decimals.
- `printable(text: string): string` replaces `\p{Cc}`, `\p{Cf}`, U+2028, U+2029 with `?`.
- `register(code, name)`, `signIn()`, `signWith(bytes: Uint8Array): Promise<PasskeyProof | null>` (`null` when the person cancels); all pass `userVerification: 'required'`, algorithm −7.
- `api<T>(path, init?): Promise<T>` on `/api`; throws `ApiError { status }`.
- `type FormValues` and `buildMandate(values: FormValues, context: { principalId: string; replacing?: Mandate }): { mandate: Mandate } | { errors: Record<string, string> }`. New `mandate_id`; blocked categories default to `SUGGESTED_BLOCKED_MCCS`; replacing sets `supersedes`, keeps `agent_did` and `allowed_payees`; `allow_micro` is `true` whenever no allowed categories are set.

- [ ] **Step 1: Write the failing tests**

```ts
test.each(['1,000', '50.0000001', '-5', '1e3', '', ' 50', '.5'])('%j is not an amount', ...);
test('dollars convert both ways without floating point', ...); // '0.000001' <-> '1', '50' <-> '50000000'
test('direction and control characters are replaced', ...);
test('the form builds a mandate the schema accepts', ...);
test('replacing keeps the agent and payees and sets supersedes', ...);
test('micro-payments cannot be switched off without allowed categories', ...);
test('a bad amount, date or category code is reported by field', ...);
```

- [ ] **Step 2:** `pnpm install && pnpm --filter @vouchcard/web-console test` — FAIL.
- [ ] **Step 3: Implement.** `next.config.ts` rewrites `/api/:path*` to `GATEWAY_URL` (default `http://127.0.0.1:4010`) and transpiles `@vouchcard/mandate-dsl`; import only its `./bytes`, `./money`, `./schema`. TypeScript here is the native 7.x: if Next will not run with it, add TypeScript 5 as this app's own dev dependency and ledger the ruling.
- [ ] **Step 4:** same command and `pnpm --filter @vouchcard/web-console typecheck` — PASS.

### Task 8: Console screens, the browser test and the docs

**Files:**
- Create: `apps/web-console/app/{layout.tsx,globals.css,page.tsx,sign-in/page.tsx,mandates/page.tsx,passkeys/page.tsx}`, `components/*`, `proxy.ts` (or `middleware.ts`), `test/browser.test.ts`, `apps/web-console/README.md`
- Modify: `CLAUDE.md` (layout rows for `api-gateway` and `web-console`), `apps/mcp-server/README.md` (a line pointing to the console)

**Interfaces:**
- Consumes Tasks 5–7. Scripts: `start` = `next dev -H 127.0.0.1 -p 3000`.
- A request whose host is `127.0.0.1` is redirected to `localhost`.
- What each screen shows is the spec's Screens section. Before a passkey is removed, the page lists the live mandates it signed (matched on `credentialId`) and says they stay valid. The approval's bytes are built from the request object on screen: `{clearanceId, requestHash: await requestHashOf(request), maxMicros: maxAmount, decision}`.
- Approvals refresh every 3 s. A 401 goes to `/sign-in`. A failed load says so and never shows "nothing to approve". While a decision is in flight both buttons are disabled.

- [ ] **Step 1: Write the failing browser test.** It starts the gatekeeper, gateway and console (port 3100, so `CONSOLE_ORIGIN=http://localhost:3100`) and drives Chromium with a virtual authenticator (CDP `WebAuthn.addVirtualAuthenticator`: ctap2, internal, resident key, user verification).

```ts
test('register, sign in, create a mandate, approve a purchase, revoke', ...);
test('a cancelled touch sends nothing and the page still works', ...); // isUserVerified false, then true
test('a purchase decided elsewhere says so', ...);
test('an ended session returns to sign-in', ...); // clear cookies
test('127.0.0.1 is redirected to localhost', ...);
test('agent text with markup and direction characters is shown as text', ...);
```

- [ ] **Step 2:** `pnpm --filter @vouchcard/web-console test` — FAIL.
- [ ] **Step 3: Implement** the screens. The README lists the order to start a local trial: database setup, gatekeeper, `demo:setup`, gateway, console, `passkey:code`.
- [ ] **Step 4:** `pnpm exec turbo run test typecheck --concurrency=1 --force` — every task passes.
- [ ] **Step 5:** Run the README trial with the real processes, with a virtual authenticator, and leave nothing listening afterwards. The Touch ID prompt itself is the user's to try; say so in the report.
