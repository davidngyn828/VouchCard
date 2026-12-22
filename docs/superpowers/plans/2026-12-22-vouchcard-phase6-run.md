# Phase 6: Easy to Run and Show Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `pnpm start` runs all of VouchCard, `pnpm account` sets up a person's own account, and `pnpm demo` plays a purchase story to follow in the console.

**Architecture:** A new package, `apps/local-run`, holds a small launcher that runs the existing services as ordinary child processes, waits until each answers, and stops them together. Account creation generalizes the existing demo setup. The demo script plays the agent through the real MCP tools.

**Tech Stack:** TypeScript (ESM, strict), Node 24, tsx, Vitest, `@modelcontextprotocol/client` 2.6.0, Playwright 1.66.1, Docker Compose (run by the launcher only).

**Spec:** `docs/superpowers/specs/2026-12-22-vouchcard-phase6-run-design.md`

## Global Constraints

- Never `git commit`, `push`, or create or switch branches. Each task ends uncommitted; the owner gets one commit message at the end.
- Never run `docker` while building or testing. Compose is called through an injected function that tests replace.
- Services, their default ports and their environment variables stay as they are. Everything listens on 127.0.0.1 (the console is opened as `http://localhost:3000`).
- Nothing here runs with `NODE_ENV=production`.
- The passphrase is read only by `askPassphrase` (a terminal; no flag, variable or pipe). The demo agent never gets the principal's key.
- Never write over an existing account folder. Key files are mode 0600, folders 0700.
- No test calls the Anthropic API. Money is `bigint` micro-dollars.
- Verification uses local PostgreSQL (15, the project uses 17), Redis and Temporal's test server.

## Review Focus

1. Ctrl+C while still starting: everything already started is stopped, databases included (Task 4).
2. A database or Temporal the person was already running is never stopped (Task 2).
3. A non-default database address that does not answer: an error naming it, no Docker (Task 2).
4. `pnpm demo` with a stale account folder (database since wiped), too little headroom, or a rejected purchase: says what happened and what to do, no stack trace (Task 5).
5. A service that dies at once or later: named, with the end of its log, and the rest stopped (Task 3).

---

### Task 1: Account setup (`pnpm account`)

**Files:**
- Create: `apps/local-run/{package.json,tsconfig.json,vitest.config.ts}`, `apps/local-run/src/account.ts`, `apps/local-run/src/account-cli.ts`, `apps/local-run/test/{global-setup.ts,account.test.ts}`
- Modify: `apps/mcp-server/demo/setup-demo.ts`, `apps/mcp-server/package.json` (exports), `apps/api-gateway/package.json` (exports), `package.json` (scripts), `.gitignore`

**Interfaces:**
- Produces, in `setup-demo.ts`:
  - `type Terms = { creditLimit: bigint; maxPerTx: bigint; dailyLimit: bigint; monthlyCap: bigint; approvalOver: bigint; objective: string }`
  - `DEMO_TERMS: Terms` (1000, 200, 500, 1000, 50 dollars; 'Buy office supplies and data for research')
  - `createAccount(o: { db; ledger; dir; passphrase; name: string; terms: Terms }): Promise<{ env; orgId; principalId; mandateId }>`
  - `setupDemo` keeps its signature and is `createAccount` with `name: 'demo'`, `DEMO_TERMS`.
- Package exports: `@vouchcard/mcp-server/account` → `demo/setup-demo.ts`, `/passphrase` → `demo/passphrase.ts`; `"."` stays `src/app.ts`. `@vouchcard/api-gateway/codes` → `src/codes.ts`.
- Produces, in `account.ts`:
  - `type Ask = (question: string, fallback: string) => Promise<string>` (empty input gives the fallback)
  - `collectTerms(ask: Ask): Promise<{ name: string; terms: Terms }>`
  - `accountDir(root: string, name: string): string` → `<root>/.vouchcard/accounts/<name>`
- Root scripts: `"account": "pnpm --filter @vouchcard/local-run account"`. `pnpm account` creates; `pnpm account code <name>` prints a new passkey code.
- `.gitignore` gains `.vouchcard/` and `.vouchcard-run/`.

- [ ] **Step 1: Write the failing tests** in `account.test.ts`

```ts
const answers = (...given: string[]) => async (_q: string, fallback: string) => given.shift() || fallback;

test('empty answers take the defaults', async () => {
  expect(await collectTerms(answers())).toEqual({ name: 'mine', terms: DEMO_TERMS });
});
test('a name that is not a plain folder name, and an amount that is not money, are asked again', async () => {
  const got = await collectTerms(answers('../x', 'ada', 'lots', '250.50'));
  expect([got.name, got.terms.creditLimit]).toEqual(['ada', 250_500_000n]);
});
test('an account gets the terms it was asked for', async () => {
  // createAccount into a temporary dir with maxPerTx 75 dollars; then ledger reads:
  expect((await ledger.getBalances(orgId)).limit).toBe(terms.creditLimit);
  expect(mandate.max_per_tx).toBe('75000000');           // from the mandates row
  expect(statSync(join(dir, 'agent-key.pem')).mode & 0o777).toBe(0o600);
});
test('with its input piped, the command creates nothing', async () => {
  // spawn `node --import tsx src/account-cli.ts` with stdin 'ignore'
  expect(code).not.toBe(0);
  expect(said).toContain('terminal');
  expect(existsSync(accountDir(root, 'mine'))).toBe(false);
});
```

The CLI takes the folder root from `VOUCHCARD_ROOT` (default: the repository), so the last test writes to a temporary one.

- [ ] **Step 2: Run** `pnpm install --offline && pnpm --filter @vouchcard/local-run test`. Expected: FAIL, `collectTerms` not found.
- [ ] **Step 3: Implement.** The CLI checks, in order: a terminal is attached; the database answers (else "run pnpm start first"); `assertNewDir` before asking for the passphrase. It asks the passphrase twice, creates, then prints the folder, the `claude mcp add-json` line for its `mcp.json`, and a passkey code from `issueCode` with `GATEWAY_DATABASE_URL`, with `http://localhost:3000`.
- [ ] **Step 4: Run** the local-run and mcp-server tests. Expected: PASS, `demo.test.ts` unchanged and green.

### Task 2: Settings, services and databases

**Files:**
- Create: `apps/local-run/src/settings.ts`, `apps/local-run/src/databases.ts`, `apps/local-run/test/{settings,databases}.test.ts`

**Interfaces:**
- `type Ports = Record<'gatekeeper'|'webhook'|'settlement'|'payment'|'billing'|'seller'|'proxy'|'issuer'|'shop'|'gateway'|'console', number>`; `PORTS` = 4001…4010 in that order, console 3000.
- `type Service = { name: string; cwd: string; args: string[]; env: Record<string, string>; port?: number; readyLine?: string }`
- `loadSettings(env, root): Record<string,string>` — the uncommented lines of `.env.example`, overlaid by `env`. Throws on `NODE_ENV=production`.
- `services(settings, ports, root): Service[]` — the eleven above plus `worker` (no port, `readyLine: 'worker ready'`). Each gets `PATH`, `HOME` and only its own variables:

| Service | Variables besides `PORT` |
|---|---|
| gatekeeper | `DATABASE_URL`, `REDIS_URL`, and `ANTHROPIC_API_KEY` (+ `VERIFIER_MODEL`) or else `VERIFIER=fake` |
| webhook | `DATABASE_URL`, `REDIS_URL`, `WEBHOOK_SECRET` |
| settlement | `DATABASE_URL`, `WEBHOOK_SECRET` |
| payment | `DATABASE_URL`, `WALLET_PRIVATE_KEY` (set value, else 32 random bytes) |
| billing | `DATABASE_URL`, `BANK_WEBHOOK_SECRET` |
| seller | `DATABASE_URL` |
| proxy | `PROXY_DATABASE_URL`, `REDIS_URL`, `CARD_REVEAL_SECRET`, `PROXY_SHOPS` (set value, else the shop), `CARD_ISSUER_URL` |
| issuer | `AUTH_URL`, `EVENTS_URL`, `WEBHOOK_SECRET`, `CARD_REVEAL_SECRET` |
| shop | `CARD_ISSUER_URL` |
| gateway | `GATEWAY_DATABASE_URL`, `REDIS_URL`, `CONSOLE_ORIGIN`, `GATEKEEPER_URL` |
| worker | `DATABASE_URL`, `REDIS_URL`, `TEMPORAL_ADDRESS` |
| console | `GATEWAY_URL`, `NEXT_TELEMETRY_DISABLED=1`, `NEXT_DIST_DIR` if set |

- `ensureDatabases(settings, deps: { compose(args: string[]): Promise<void>; reachable(host: string, port: number): Promise<boolean> }): Promise<{ started: string[]; stop(): Promise<void> }>` — names are the compose services `postgres`, `redis`, `temporal`; addresses come from `DATABASE_ADMIN_URL`, `REDIS_URL`, `TEMPORAL_ADDRESS`. Starts with `['up','-d','--wait',...missing]`, then waits (60 s) for each to be reachable; `stop` calls `['stop',...started]`.

- [ ] **Step 1: Write the failing tests**

```ts
test('each service gets only its own variables', () => {
  const by = Object.fromEntries(services(loadSettings({}, root), PORTS, root).map((s) => [s.name, s.env]));
  expect(Object.keys(by).length).toBe(12);
  expect(Object.keys(by).filter((n) => by[n]!.WALLET_PRIVATE_KEY)).toEqual(['payment']);
  expect(by.gatekeeper).toMatchObject({ VERIFIER: 'fake' });
  expect(by.proxy!.DATABASE_URL).toBeUndefined();
});
test('with an API key the check is the real one', () => { /* ANTHROPIC_API_KEY: 'k' → no VERIFIER */ });
test('production is refused', () => {
  expect(() => loadSettings({ NODE_ENV: 'production' }, root)).toThrow('production');
});
test('what already answers is neither started nor stopped', async () => {
  const d = await ensureDatabases(settings, { compose, reachable: async () => true });
  await d.stop();
  expect(calls).toEqual([]);
});
test('only what was missing is started, and only that is stopped', async () => {
  // reachable: postgres yes; redis and temporal only after compose up
  await d.stop();
  expect(calls).toEqual([['up', '-d', '--wait', 'redis', 'temporal'], ['stop', 'redis', 'temporal']]);
});
test('an address of your own that does not answer is an error, not a reason to start Docker', async () => {
  await expect(ensureDatabases({ ...settings, REDIS_URL: 'redis://127.0.0.1:1111' }, deps)).rejects.toThrow('127.0.0.1:1111');
  expect(calls).toEqual([]);
});
```

- [ ] **Step 2: Run** the local-run tests. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement** both files. `args` mirrors each package's start script (`['--import','tsx','src/server.ts']`; `demo/serve-seller.ts`, `demo/serve-shop.ts`, `src/worker.ts`; the console runs `next dev -H 127.0.0.1 -p <port>` from its own `node_modules`).
- [ ] **Step 4: Run.** Expected: PASS.

### Task 3: Supervising the processes

**Files:**
- Create: `apps/local-run/src/processes.ts`, `apps/local-run/test/processes.test.ts`

**Interfaces:**
- `supervise(list: Service[], o: { logDir: string; say(line: string): void; readyMs?: number; signal?: AbortSignal }): Promise<{ failed: Promise<string>; stop(): Promise<void> }>`
- Before spawning anything, every `port` is checked: `port 4001 (gatekeeper) is already in use`.
- Ready: the port answers, or `readyLine` appears in the log. Default `readyMs` 120 000 (the console compiles slowly).
- Each child runs in its own process group (`detached`), writes to `<logDir>/<name>.log` (mode 0600). `stop` signals the groups with SIGTERM, then SIGKILL after 5 s.
- A failure to start rejects with `<name> did not start:` and the last 20 log lines, after stopping the rest. A later exit resolves `failed` with `<name> stopped:` and the same.

- [ ] **Step 1: Write the failing tests**, using tiny `node -e` services:

```ts
test('it is ready once every service answers, and stop ends them all', async () => { /* two listeners: both ports answer; after stop(), neither */ });
test('a port already in use is named and nothing is started', async () => {
  await expect(run).rejects.toThrow(`port ${taken} (b) is already in use`);
  expect(existsSync(marker)).toBe(false);          // service a writes it on start
});
test('a service that dies at once is named with its log, and the rest are stopped', async () => {
  await expect(run).rejects.toThrow(/b did not start:[\s\S]*boom/);
  expect(await answers(portOfA)).toBe(false);
});
test('a service that dies later is reported', async () => {
  expect(await up.failed).toMatch(/b stopped:[\s\S]*boom/);
});
test('one that never answers times out', async () => { /* readyMs: 500 → rejects 'did not start' */ });
test('a process that a service started goes with it', async () => { /* child spawns a listener grandchild; after stop() its port is free */ });
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS, and `pgrep -f boom` finds nothing.

### Task 4: `pnpm start`

**Files:**
- Create: `apps/local-run/src/start.ts`, `apps/local-run/src/start-cli.ts`, `apps/local-run/test/start.test.ts`
- Modify: `temporal/workflows/src/worker.ts` (log `worker ready` before `run()`), `apps/mcp-server/demo/serve-seller.ts` and `apps/card-simulator/demo/serve-shop.ts` (port from `PORT`, printed address follows), `package.json` (`"start": "pnpm --filter @vouchcard/local-run start"`)

**Interfaces:**
- Consumes: Tasks 2 and 3.
- `start(o: { env; root: string; say(line): void; signal?: AbortSignal; ports?: Ports; compose?; browserPath?: () => string }): Promise<{ failed: Promise<string>; stop(): Promise<void> }>` — `stop` stops the services, then the databases this call started.

Order: load settings → check the browser (`chromium.executablePath()` exists, else throw naming `pnpm --filter @vouchcard/enclave-proxy exec playwright install chromium`) → `ensureDatabases` → migrate and set local passwords by running `packages/db/src/setup-local.ts`, only when `DATABASE_ADMIN_URL` is the default (otherwise say it was skipped) → `supervise` → say the console address, the log folder `.vouchcard-run/logs`, and, without an API key, `The cart check is the fake one: every cart passes it. Your mandate's rules still apply.`

- [ ] **Step 1: Write the failing tests** (real databases, Temporal from `TestWorkflowEnvironment.createLocal()`, `ports` 48xx, `NEXT_DIST_DIR=.next-test` (already ignored by git))

```ts
test('everything starts and answers, and stop leaves nothing listening', async () => {
  const up = await start(options);
  for (const port of Object.values(testPorts)) expect(await answers(port)).toBe(true);
  expect((await fetch(`http://127.0.0.1:${testPorts.console}/`)).status).toBe(200);
  expect(said.join('\n')).toContain('the fake one');
  await up.stop();
  for (const port of Object.values(testPorts)) expect(await answers(port)).toBe(false);
  expect(composed).toEqual([]);
});
test('a missing browser is named before anything starts', async () => {
  await expect(start({ ...options, browserPath: () => '/nowhere' })).rejects.toThrow('playwright install chromium');
});
test('interrupted while starting, it stops what it started', async () => {
  // abort as soon as the first "ready" line is said
  await expect(starting).rejects.toThrow('interrupted');
  for (const port of Object.values(testPorts)) expect(await answers(port)).toBe(false);
});
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The CLI's `compose` is `docker compose` run at the root. SIGINT, SIGTERM and SIGHUP abort or stop, once; a second Ctrl+C does not cut the cleanup short. `failed` prints the message, stops, exits 1.
- [ ] **Step 4: Run.** Expected: PASS. Then `pnpm start` by hand with local databases and Temporal's test server, open the console, Ctrl+C. Expected: "ready" line; afterwards `lsof -iTCP -sTCP:LISTEN` shows none of 4001–4010 or 3000.

### Task 5: `pnpm demo`

**Files:**
- Create: `apps/local-run/src/demo.ts`, `apps/local-run/src/demo-cli.ts`, `apps/local-run/test/demo.test.ts`
- Modify: `package.json` (`"demo": "pnpm --filter @vouchcard/local-run demo"`)

**Interfaces:**
- Consumes: `start` (Task 4), `setupDemo` and `askPassphrase` (Task 1), `buildServer`/`loadConfig` from `@vouchcard/mcp-server`.
- `story(o: { tool(name, args): Promise<any>; mandateId: string; shopOrigin: string; sellerUrl: string; consoleUrl: string; say(line): void; pause(): Promise<void>; pollMs?: number }): Promise<{ small: string; large: string; blocked: string; micro: string }>` — the final status of each step.

The four steps, each preceded by what to look for and `pause()`:
1. `request_payment_clearance` $20 at `Acme Supplies`, MCC 5734 → `autofill_checkout` at `<shop>/checkout?total=20.00` → `paid`.
2. $60 → `PENDING_APPROVAL`; say to decide it at the console; poll `check_payment_clearance` every `pollMs` (2 s) until it changes; if `APPROVED`, check out at `?total=60.00`; otherwise say it was not bought.
3. $20 with MCC `7995` → `DENIED`, say the reasons.
4. `pay_x402_resource` at the seller → `paid`; say it is billed within a minute and where to see it.

It ends with the ledger and evidence pages' addresses. Before step 1 it reads `check_credit_headroom`; an error or no such mandate means a stale folder ("remove .vouchcard-demo and run pnpm demo again"), and `largestCardTotal` under 60 means say that today's demo budget is used up and how to start over.

- [ ] **Step 1: Write the failing tests**

```ts
test('the story runs on the real services, with the test as the person', async () => {
  // start() on test ports; setupDemo; approve with decide() from apps/mcp-server/demo/decide when step 2 is waiting
  expect(await story(o)).toEqual({ small: 'paid', large: 'paid', blocked: 'DENIED', micro: 'paid' });
  await expect.poll(() => balances(), { timeout: 90_000 }).toMatchObject({ held: 0n, receivable: 80_004_000n });
});
test('a rejected purchase is said plainly and the story goes on', async () => {
  expect(await story(o)).toMatchObject({ large: 'REJECTED', micro: 'paid' });
});
test('a folder left from a wiped database says what to do', async () => {
  // unknown org in the MCP settings
  await expect(story(o)).rejects.toThrow('remove .vouchcard-demo');
});
test('a used-up budget is said before anything is bought', async () => {
  await expect(story(o)).rejects.toThrow('budget');
  expect(called).toEqual(['check_credit_headroom']);
});
```

The shop's address in the demo account and the proxy's `PROXY_SHOPS` must agree on test ports: `createAccount` writes the defaults, and the test passes its own `shopOrigin`/`sellerUrl` and `VOUCHCARD_LOCAL_HOSTS`.

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The CLI: services must be up (else "run pnpm start first"); make the demo account in `.vouchcard-demo/` if missing (terminal passphrase, twice); if the account has no passkey, print a code; build the MCP server in process over `InMemoryTransport` from that folder's `mcp.json`; `pause` waits for Enter.
- [ ] **Step 4: Run.** Expected: PASS. Then `pnpm demo` once by hand, approving step 2 in the console with a passkey. Expected: all four steps as above. If a passkey cannot be used from the builder's session, say so and leave this to the owner.

### Task 6: Documentation and the whole suite

**Files:**
- Modify: `README.md`, `CLAUDE.md`, `apps/mcp-server/README.md`, `apps/web-console/README.md`

- [ ] **Step 1: README.** A "Getting started" section at the top: what to install (Node 24, pnpm, Docker, the browser), then `pnpm install`, `pnpm start`, `pnpm demo`, `pnpm account`; what is simulated; where logs are; how to start over. The per-phase sections stay as reference. The two app READMEs point to it and keep their manual steps.
- [ ] **Step 2: CLAUDE.md.** Layout row `apps/local-run` (`pnpm start`, account setup and demo, Phase 6) and phase line `6. Easy to run and show`.
- [ ] **Step 3: Run** `caffeinate -i pnpm exec turbo run test typecheck --concurrency=1 --force`. Expected: all tasks successful.
- [ ] **Step 4: Check** `git status` shows no `.vouchcard*`, log or build folder, and no `server.ts`, `worker.ts` or `next dev` process remains.
