# VouchCard

Intent-scoped credit for autonomous AI agents. See `CLAUDE.md` for the architecture.

## Getting started

Everything runs on your own machine. You need Node 24, pnpm, Docker (started) and a desktop browser with passkey support.

```sh
pnpm install
pnpm --filter @vouchcard/enclave-proxy exec playwright install chromium   # the checkout browser, once
pnpm start                                                                # leave it running; Ctrl+C stops it
```

Then, in a second terminal:

```sh
pnpm demo
```

The demo makes a demo account (you choose a passphrase for its approval key) and gives you a code to register a passkey at <http://localhost:3000>. A script then plays the agent, pausing before each step:

1. A $20 purchase within the mandate: approved and paid at the demo shop.
2. A $60 purchase: it waits for you to approve or reject it in the console, with your passkey.
3. A gambling merchant: denied.
4. A micro-payment to a paid API: billed by a background job within about a minute.

To set up an account with your own limits, and connect your own agent to it:

```sh
pnpm account               # asks for a name, limits and a passphrase; prints the command that connects Claude Code
pnpm account code <name>   # a new passkey code; a code is good for 10 minutes and one use
```

**What is simulated.** The card issuer, the shop, the paid API and the chain are stand-ins: no real money moves. Without `ANTHROPIC_API_KEY`, the check that a cart matches the mandate's purpose is faked and passes every cart; the amount, merchant category and expiry rules still apply. With the key set, `pnpm start` uses the real check, which is billed to your Anthropic account.

**Where things are.** `pnpm start` uses the local settings in `.env.example`; a variable set in your shell wins. Logs are in `.vouchcard-run/logs`, one file for each service. The demo account is in `.vouchcard-demo/` and your own accounts are in `.vouchcard/accounts/`. Those folders hold keys and are ignored by git. The services listen on this machine only, on ports 3000 and 4001–4010.

**Starting over.** To get a new demo account, delete `.vouchcard-demo/`. To erase all data, stop `pnpm start`, run `docker compose down -v` (this deletes the databases), and delete `.vouchcard-demo/` and `.vouchcard/`: the accounts in them no longer exist.

The sections below describe each part and how to run it by hand.

## Phase 1

- `packages/mandate-dsl`: Ed25519-signed mandates and deterministic rule evaluation.
- `packages/db`: ledger schema, with append-only and balance rules enforced by PostgreSQL.
- `apps/ledger-service`: credit limits, holds, captures, releases, micro debits, repayments and force-posts, as an in-process module.

## Phase 2

- `apps/intent-gatekeeper`: an agent submits its cart before paying. It is checked against the mandate's rules and by a language model. The result is a short-lived unlock, a denial, or a wait for the principal's approval.
- `apps/jit-auth-engine`: the card authorization webhook. It matches the charge to an unlock and places a hold. It calls no model.
- `packages/unlock-store`: the Redis unlocks the two share.

### Running the services

After `pnpm install` and `pnpm db:up`, apply the migrations (`pnpm test` does this) and set a password for `vouch_app`.

| Variable | Used by | Value |
|---|---|---|
| `DATABASE_URL` | both | connection for the `vouch_app` role |
| `REDIS_URL` | both | Redis connection |
| `WEBHOOK_SECRET` | jit-auth-engine | shared HMAC secret with the card issuer |
| `ANTHROPIC_API_KEY` | intent-gatekeeper | key for the verifier |
| `VERIFIER` | intent-gatekeeper | `fake` approves every cart, for local development only; refused alongside a key or with `NODE_ENV=production` |
| `VERIFIER_MODEL` | intent-gatekeeper | optional, defaults to `claude-opus-5-6` |

```sh
pnpm --filter @vouchcard/intent-gatekeeper start   # port 4001
pnpm --filter @vouchcard/jit-auth-engine start     # port 4002
```

`PORT` and `HOST` override the defaults; both listen on 127.0.0.1 only. There is no public API yet for creating organizations, agents or mandates; use `@vouchcard/ledger-service` in-process.

Claude Opus 5.6 requires 30-day data retention on the Anthropic account.

| Endpoint | Caller | Purpose |
|---|---|---|
| `POST /v1/intents/clear` | agent | submit a cart for clearance |
| `GET /v1/intents/:id` | agent or principal | read a clearance |
| `POST /v1/intents/:id/approve` | principal | approve or reject a pending clearance |
| `POST /webhooks/issuer/auth` | card issuer | authorize a charge |

Requests to the gatekeeper are signed with the caller's Ed25519 key (`signRequest` in `@vouchcard/mandate-dsl`). Webhooks are signed with HMAC-SHA256 over `timestamp.body`.

### Limits

- The cart is reported by the agent. The checks confirm that the charge matches the cleared merchant and maximum, not that the goods are what the agent said.
- The issuer is simulated; there is no real card network yet.
- A card declined before it claims an unlock is recorded in Redis only, for 24 hours.
- If the webhook process dies between placing a hold and recording it, the sweep releases it after 5 minutes.

## Phase 3, part 1: card lifecycle

- `packages/rail-adapters`: the issuer interface and the simulated issuer.
- `apps/settlement-service`: applies captures, reversals and refunds to the ledger (port 4003).
- `temporal/workflows`: every 15 minutes, releases holds nobody will finish.

```sh
pnpm --filter @vouchcard/settlement-service start   # DATABASE_URL, WEBHOOK_SECRET
pnpm --filter @vouchcard/workflows start            # DATABASE_URL, TEMPORAL_ADDRESS
```

`POST /webhooks/issuer/events` is signed like the authorization webhook.

| Field | `capture` | `reversal` | `refund` |
|---|---|---|---|
| `type`, `event_id`, `card_token` | required | required | required |
| `amount_cents` | required | optional (all that remains) | required |
| `authorization_id` | required | required | optional |
| `final` (default `true`) | optional | not allowed | not allowed |

It answers 200 with `outcome` (`POSTED`, `NOOP` or `UNMATCHED`) once recorded, 409 if an event ID is reused with different content, and 503 when the issuer should send it again.

- A capture with no approval behind it is still posted: the money has moved.
- A capture or reversal that arrives before its authorization closes the card.
- A refund larger than what is owed leaves a credit balance (negative receivables). It does not restore the mandate's daily or monthly budget.
- Holds are released after 7 days; authorizations left unfinished after 5 minutes.
- `UNMATCHED` events are stored in `card_events` for a person to look at. There is no screen for them yet.

## Phase 3, part 2: x402 micro-payments

- `apps/payment-service`: an agent sends a seller's `402` terms and gets back a signed payment header (port 4004).
- `temporal/workflows`: every minute, bills each payment the chain shows as used and frees each one that expired unused.
- `packages/request-auth`: the signed-request authentication the gatekeeper and payment service share.

```sh
pnpm --filter @vouchcard/payment-service start     # DATABASE_URL, WALLET_PRIVATE_KEY
```

`WALLET_PRIVATE_KEY` is `0x` and 64 hex digits. It is the platform's wallet: keep it out of the repository and out of logs.

`POST /v1/payments` is signed with the agent's key, like the gatekeeper's requests.

| Field | Value |
|---|---|
| `idempotencyKey` | the same key and terms return the same answer; the same key with other terms is 409 |
| `mandateId` | the mandate to pay under |
| `paymentRequired` | the seller's `PAYMENT-REQUIRED` header, as received |

It answers `{paymentId, state, reasons, paymentSignature?}`. Send `paymentSignature` to the seller as `PAYMENT-SIGNATURE`. `REFUSED` carries the reasons; after `REFUSED` or `FREED`, use a new key.

- Paid: USDC on Base Sepolia, x402 v2, `exact` scheme (EIP-3009). One USDC is billed as one dollar.
- At most $1 per payment, whatever the mandate allows. Anything that would need approval is refused.
- A signature is valid for the seller's `maxTimeoutSeconds`, at most 5 minutes. Unused money is freed one minute after that.
- A mandate may list `allowed_payees` (lowercase addresses); those sellers do not count as first-time.

### Limits

- **The chain is simulated.** No money moves and nothing talks to a network.
- The payment terms come from the agent. A hijacked agent can name its own wallet as the seller, and a blockchain has no chargeback. The mandate's limits, the $1 ceiling and first-time-seller refusal are the bounds.
- Revoking a mandate does not cancel a payment already signed.

## Phase 3, part 3: statements

- `packages/statements`: issues one bill per organization for each completed UTC month, and works out whether it is paid.
- `apps/billing-service`: serves statements and receives repayments from the bank (port 4005).
- `temporal/workflows`: daily, issues every missing statement.

```sh
pnpm --filter @vouchcard/billing-service start     # DATABASE_URL, BANK_WEBHOOK_SECRET
```

| Endpoint | Caller | Purpose |
|---|---|---|
| `GET /v1/statements` | principal | list statements, newest first |
| `GET /v1/statements/:id?page=1` | principal | totals by kind, x402 totals by seller, and 100 lines a page |
| `POST /webhooks/bank/repayments` | bank | `{payment_ref, org_id, amount_cents}`, signed like the card issuer's webhooks |

Money is in micro-dollars, as decimal strings.

- A statement never changes. A charge recorded late goes on the next one.
- The amount due is the closing balance rounded down to whole cents; the remainder carries forward.
- Due on the 15th of the following month, or 14 days after issue if that is later.
- Repayments and refunds pay a statement. Status is `DUE`, `PAID` or `OVERDUE`.
- A repayment above what is owed leaves a credit balance.

### Limits

- **The bank is simulated**, and nothing collects automatically.
- **Overdue has no consequence.** Spending continues up to the credit limit.
- No interest, fees, documents or notices.

## Phase 4, part 1: MCP server

`apps/mcp-server` lets an agent such as Claude see what it may spend, ask for clearance and pay HTTP 402
resources. See [its README](apps/mcp-server/README.md) to try it.

## Phase 4, part 2: enclave proxy and checkout

- `apps/enclave-proxy`: pays a cleared purchase with a browser of its own, so the agent never sees a card number (port 4007). It pays only the shops listed in its settings.
- `apps/card-simulator`: the simulated card issuer, which keeps card numbers in memory only (port 4008), and a demo shop (port 4009).

The MCP server gains `autofill_checkout` (fills a checkout form) and `execute_tokenized_checkout` (sends the card token to the shop). Both answer `paid`, `declined`, `not_attempted` or `unknown`, read from VouchCard's own records and never from the shop's page. Settings, what a checkout page needs and the limits are in the [MCP server's README](apps/mcp-server/README.md#the-proxys-settings).

## Phase 5, part 1: the console, acting

- `apps/web-console`: Next.js, at <http://localhost:3000>. Approve or reject waiting purchases, create, replace and revoke mandates, and manage passkeys.
- `apps/api-gateway`: the console's back end (port 4010).

Every change needs its own passkey touch, so no service holds a key that can sign for you. See [the console's README](apps/web-console/README.md).

## Phase 5, part 2: the console, watching

- **Activity:** purchase requests, card charges, refunds and micro-payments, updating by itself, with why anything was refused.
- **Ledger:** a chart of available, held and owed credit, and both sides of every transaction.
- **Evidence:** one page for each purchase, from the signed mandate to what the merchant charged, saying whether each signature still checks out. It downloads as one file.

## Phase 5, part 3: chaos testing

`packages/chaos` contains tests only. They stop, kill and starve the services partway through each flow, then check that the books still balance. [What VouchCard does when something fails](docs/failure-behavior.md) lists each failure, what clears it up, how long that takes, and the known gaps.

## Phase 6: easy to run and show

`apps/local-run`: the `pnpm start`, `pnpm account` and `pnpm demo` commands described under [Getting started](#getting-started).

## Running the tests

Needs Node 24, pnpm and Docker (PostgreSQL, Redis and Temporal). The first test run downloads Temporal's test servers.

```sh
pnpm install
pnpm --filter @vouchcard/enclave-proxy exec playwright install chromium
pnpm db:up
pnpm test
pnpm typecheck
```

The database role `vouch_app` is created without a password. The tests set a local one; any other environment must set its own with `ALTER ROLE vouch_app PASSWORD ...`.
