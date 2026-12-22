# VouchCard Phase 2: intent gatekeeper and card authorization

Status: approach approved 2026-12-22.

Items marked **(call)** were filled in while writing and were not discussed. Check those.

## Intent

A card network gives an issuer well under two seconds to answer a charge, which is too little for an AI check. Phase 2 splits spending in two: the agent first gets a cart cleared against its mandate (seconds, may use an AI check or a human), then the card charge is approved or declined by fixed rules in under 100 ms.

It builds on the Phase 1 ledger and mandates (`apps/ledger-service`, `packages/mandate-dsl`, `packages/db`).

## Goals

- `apps/intent-gatekeeper`: `POST /v1/intents/clear`, approval of paused clearances, and status lookup.
- `apps/jit-auth-engine`: `POST /webhooks/issuer/auth` for a simulated Lithic/Stripe Issuing payload.
- A five-minute, single-use unlock in Redis linking the two.
- Under 100 ms internal time for the webhook, with no AI calls in it.

## Non-goals

Real card issuers and real card numbers, capture/reversal/refund webhooks, standing or subscription cards, Temporal, dashboard and notifications, MCP, checkout filling, currencies other than USD, a public API gateway, rate limiting.

## Anti-goals

- An approval that can be obtained by someone who is not the agent, or a human approval by someone who is not the mandate's owner.
- One clearance paying for two charges.
- Any failure (AI check, Redis, database, timeout) that turns into an approval.

## What this cannot protect against

A card charge does not say what was bought. The gatekeeper checks the cart **the agent reports**. A hijacked agent that reports a monitor and then buys a gift card at the same merchant for the same amount will pass. Closing this needs the checkout to be read or filled outside the agent (the Phase 4 enclave proxy). Phase 2 limits the damage to one charge, at one merchant, up to the cleared amount.

## Approaches

| Option | Trade-off |
|---|---|
| **A. Two small services that both import the ledger module (chosen)** | No extra network hop in the 100 ms path. Both need database access. |
| B. The ledger as its own HTTP service | Cleaner boundary, but adds a hop and a second failure point to the webhook. |
| C. One process serving both | Simplest, but a slow AI check shares a process with the card path. |

## Stack and layout

Fastify, Redis (`ioredis`), real PostgreSQL and Redis in tests. Redis is added to `docker-compose.yml`. Shared unlock record and Redis operations live in `packages/unlock-store` **(call)**.

## Authentication

- **Agents** get an Ed25519 public key on `agent_identities`. Each request carries organization ID, agent DID, timestamp and a signature over a domain prefix, organization ID, agent DID, method, path, timestamp and body hash. Timestamps more than five minutes off are refused. An agent without a key cannot call. **(call: request format)**
- **Mandate owners** read and decide paused clearances with requests signed by the principal's key. An approval signs a domain prefix plus canonical JSON of the clearance ID, a hash of the **whole stored request** (mandate, merchant, URL, MCC, currency, lines, totals), the maximum amount and the decision.
- **Reads** are limited to the agent that requested the clearance and the mandate's owner. Only the agent is ever given the card token.
- **Issuer webhooks** carry an HMAC-SHA256 signature over timestamp and raw body, with a shared secret from the environment.

## Clearance

Request: idempotency key, mandate ID, merchant name and URL, expected MCC, itemized cart, total, currency, optional invoice or screenshot hash, reasoning trace ID.

- The expected MCC is supplied by the agent **(call)**. The mandate's category rules are applied again to the real MCC at charge time.
- Lines, tax and shipping must add up to the total **(call)**.
- **Maximum charge** = total + 3%, rounded down to the micro. All amount rules are checked against this maximum, so the buffer cannot push a charge over a limit or approval threshold after the fact.
- **First-time merchant** means this organization has no earlier clearance with the same normalized merchant name that led to an `AUTHORIZED` charge **(call)**. Card descriptors are not compared.
- Merchant names shorter than four characters after normalizing, or generic ones (`STORE`, `SHOP`, `MARKET`, `ONLINE`, `PAYMENT`), are refused **(call)**.

Order:

1. Authenticate; return the stored result if the idempotency key was seen (a different request under the same key is an error).
2. Fixed rules: mandate live and belonging to this agent, limits, categories, currency, agent active, credit available. This is a read-only preview added to the ledger service. Any denial ends here.
3. AI check of the cart against the mandate's `semantic_objective`.
4. Result: `DENIED`, `PENDING_APPROVAL` or `APPROVED`.

`PENDING_APPROVAL` happens when the mandate's escalation policy applies or the AI check is unsure.

Clearance does **not** reserve credit. Other spending can use it up first, and the charge is then declined.

### AI check

A `Verifier` interface: objective, merchant and cart in; `MATCH`, `MISMATCH` or `UNSURE` with flags and a reason out. `MISMATCH` denies.

- Cart and merchant text are untrusted: passed as data inside delimiters they cannot close, with no tools available to the model, and only the structured answer is read.
- A Claude implementation is used when `ANTHROPIC_API_KEY` is set. Model is configurable.
- With no key the service refuses to start unless a fake verifier is explicitly selected for tests or local development **(call)**.
- Error, malformed answer or a five-second timeout denies.

### Human approval

A paused clearance expires after ten minutes. `POST /v1/intents/{id}/approve` takes a signed approve or reject. Approval re-runs the fixed rules, then creates the unlock. A decision is final. The owner reads the request from the gatekeeper itself, not from the agent's account of it (the agent only passes along the clearance ID, as there are no notifications yet). The agent polls `GET /v1/intents/{id}` for the result.

### Unlock

An approved clearance creates one simulated single-use card: an opaque token that is not a card number, returned to the agent. The unlock in Redis is keyed by that token, lives five minutes and holds everything the webhook needs: organization, mandate, agent, maximum amount, currency, normalized merchant, first-time flag and clearance ID.

## Card authorization

Payload: issuer transaction ID, card token, amount in cents, currency, merchant descriptor, MCC. Response: HTTP 200 with `APPROVED` or `DECLINED` and reasons. A bad signature gets 401.

1. Verify the signature and validate the payload strictly.
2. Fingerprint the payload. If the transaction ID already has a decision (Redis cache, then `card_transactions`), return it when the fingerprint matches and decline when it differs. Incremental authorizations are therefore declined in this phase.
3. Read the unlock. None means decline.
4. Check currency, amount ≤ maximum, and merchant. A mismatch declines and leaves the unlock usable.
5. Claim the unlock atomically for this transaction ID. A claim by another transaction declines.
6. Insert `card_transactions` as `PENDING` (unique transaction ID).
7. `reserveHold` with idempotency key `auth:simulated:{transaction id}`, the real MCC and the clearance ID. If the ledger declines, record `DECLINED` and release the claim. A clearance a human approved passes its ID as the approval reference.
8. Move the row from `PENDING` to `AUTHORIZED`. Answer `APPROVED` only if that update succeeded.

**One hold per clearance** is enforced in the database: `holds` gets a unique clearance ID, written by `reserveHold`, which rejects a second one. Redis losing a claim therefore cannot pay twice. A released hold still uses up its clearance.

**A request that finds `PENDING`** (a retry after a crash, or a concurrent duplicate) moves it to `DECLINED`, releases any hold for that key and declines. The original then fails its own update, releases its hold and declines. So a charge is only ever approved after `AUTHORIZED` is committed, and every other hold is released.

**Fail closed:** every error before `AUTHORIZED` declines, records `DECLINED` and releases the hold, idempotently. An error after it (such as writing the cache) does not change the answer. If the database cannot be reached to record a decline, the hold stays until a retry or the Phase 3 expiry job. If the `AUTHORIZED` commit itself is in doubt, the service tries to move the row to `DECLINED` and release; if that also fails, a retry returns whatever was recorded.

**Deadline** **(call)**: one second for the whole request, including waiting for a database connection. Pool acquire, lock and statement timeouts are set, and Redis does not queue commands while disconnected.

**Merchant match** **(call)**: uppercase, drop processor prefixes (`SQ *`, `TST*`, `PAYPAL *`), split into words. One or more whole leading words of the descriptor, joined, must equal the cleared name without spaces. A descriptor cut off by the network may instead be the start of the cleared name, if at least twelve characters. This still lets `Amazon` match `AMAZON GIFT CARDS`, so the merchant limit is weaker than the amount limit.

If the issuer gives up before receiving an approval, the hold stays until the Phase 3 expiry job.

## Data

New migration; earlier migrations are not edited.

- `agent_identities`: add `public_key`.
- `intent_clearances`: request fields, cart and its hash, requested and maximum amounts, verdict, status, approval signature, trace ID, expiry.
- `virtual_cards`: clearance, mandate, issuer provider, token (unique), type `SINGLE_USE`, status.
- `card_transactions`: card, clearance, issuer transaction ID (unique per provider), state `PENDING`, `AUTHORIZED` or `DECLINED`, payload fingerprint, MCC, merchant, amount, reasons, hold ID, parsed payload fields only.
- `holds`: add a unique, optional `clearance_id`.
- Indexes for the spend sums on `holds` and `ledger_transactions`.
- The service database role may update only the columns that change state.

## Tests

- Clearance: each fixed-rule denial, buffered amount at a limit and at an approval threshold, each verifier outcome, verifier timeout, cart that does not add up, injection text in a cart cannot break the delimiters, idempotency.
- Authentication: unsigned, stale, wrong key, another agent's mandate or clearance, a request replayed into another organization, approval signed by the wrong key or for a changed amount.
- Webhook: approve path creates one hold; over maximum, wrong merchant, wrong MCC, no unlock, expired unlock; same transaction repeated and concurrently; two transactions racing for one unlock give one approval; Redis or database down declines; retry after a crash between hold and record; same transaction ID with a larger amount; a lost Redis claim cannot create a second hold; every failure after the hold leaves it released.
- No verifier is reachable from the webhook service.
- Latency: p99 under 100 ms over 200 sequential authorizations, measured in process on a local database **(call)**. Concurrent latency is reported, not asserted.

## Constraints

No commits, pushes or branch changes by the implementer.

## Left to the builder

File layout, route schemas and error bodies, column names, Redis key names and scripts, prompt wording.
