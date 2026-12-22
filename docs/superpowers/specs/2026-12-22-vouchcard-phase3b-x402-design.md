# VouchCard Phase 3, part 2: x402 micro-payments

Status: approved 2026-12-22, with the seller list added.

Items marked **(call)** were filled in while writing and were not discussed. Check those.

## Intent

Some APIs answer `402 Payment Required` and want a fraction of a cent per request, too little for a card charge. An agent should be able to pay them from the same credit line as its card, within the same mandate, without ever holding a wallet key.

x402 sellers are paid on a blockchain, mostly in USDC. So VouchCard pays from its own wallet and bills the customer in dollars.

## Goals

- `apps/payment-service` **(call)**: an agent sends a seller's x402 v2 payment terms and gets back a signed payment header.
- Mandate limits and credit apply before anything is signed.
- Every signed payment ends up billed or freed.
- Real x402 v2 message formats and signatures ([specification](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md)), with a simulated blockchain.

## Non-goals

Test or real networks, wallet funding, MPP, the `upto` and `batch-settlement` schemes, tokens other than USDC, human approval of a paused payment, an AI check, seller refunds, a proxy that calls the seller for the agent.

## Anti-goals

- Freeing money while a signed payment can still be used.
- A signed payment with nothing reserved for it.
- The agent or a log seeing the wallet key.

## Approaches

| Option | Trade-off |
|---|---|
| **A. VouchCard signs, the agent retries with the seller (chosen)** | Small and fast; VouchCard never fetches agent-supplied URLs. It does not see the seller's response, so it confirms payment from the chain. |
| B. VouchCard proxies the request | Sees what happened, but must fetch arbitrary URLs and carry every body. |

## Flow

1. The agent calls the seller and gets a 402 with a `PAYMENT-REQUIRED` header.
2. The agent sends it to `POST /v1/payments` with an idempotency key and mandate ID. The request is signed with the agent's key, as for the gatekeeper.
3. VouchCard picks an accepted entry it supports, records the payment, checks the mandate and credit, reserves the amount and returns the `PAYMENT-SIGNATURE` value.
4. The agent retries with that header.
5. A job checks the chain: a used payment is billed; an unused one is freed after it expires.

## Rules

**Accepted terms.** `x402Version` 2, scheme `exact`, transfer by EIP-3009, and a network and token contract from the service's own list; at first only USDC on Base Sepolia (`eip155:84532`) **(call)**. The token's signing domain also comes from that list, never from the seller's terms. Anything else is refused. One USDC counts as one dollar **(call)**; its six decimals match our micro-dollars.

**Checks.** The mandate's `micro` rules as they stand: amount limits, expiry, revocation, and `MICRO_NOT_ALLOWED` when there is a category allowlist without `allow_micro`. Category block lists cannot apply, as a payment has no category. Anything that would need approval is refused. A seller is identified by the address being paid; "first time" means no earlier billed payment from this organization to it **(call)**. A service-wide ceiling of $1 per payment also applies **(call)**.

**Known sellers.** The signed mandate gains an optional `allowed_payees` list of addresses, written in lowercase. A listed seller does not count as first-time. The list does not block other sellers. Mandates signed without it are unaffected.

**Money.** The amount is reserved as a ledger hold under the mandate, so it counts against daily and monthly limits at once. The ledger gets a reserve operation for micro-payments, since today's card reserve requires a category. Payment confirmed: the hold is captured. The existing `MICRO_DEBIT` is not used by this path.

**Expiry.** A signature is valid for the seller's `maxTimeoutSeconds`, at most 5 minutes **(call)**. The hold is freed only when that time plus one minute **(call)** has passed **and** the chain says the payment was not used. If the chain cannot be asked, the hold stays. The Phase 3 sweep must not expire these holds after seven days.

**Confirmation** comes only from the chain, never from the agent's copy of the seller's receipt. A Temporal schedule checks open payments every minute **(call)**.

**Idempotency.** The same key and terms return the same signed header; the same key with different terms is refused. A new key is a new payment and is charged again.

**Order and failure.** Record, then reserve, then sign. The header is saved in the same step that marks the payment `SIGNED`, and returned only if that step succeeds. A payment stuck before that for five minutes **(call)** is freed by the job, and the late request then gets no signature. A signed header that may have left the service is never freed early.

**Keys.** One platform wallet key from the environment. Signing uses `viem` **(call)**. The key, signatures and headers are never logged.

## Simulated chain

A `Chain` interface answers one question: has this payer's nonce been used on this token? The simulation stores used nonces in PostgreSQL. A test-only facilitator function verifies a signed header as a real facilitator would (signature, amount, recipient, validity window) and marks the nonce used. A tiny simulated seller exercises the whole round trip in tests.

## Data

New migrations only: `payments` (organization, agent, mandate, idempotency key, request fingerprint, network, token, recipient, amount, nonce, expiry, hold, state `RECEIVED`, `REFUSED`, `SIGNED`, `PAID` or `FREED`, the signed header), and the simulated chain's used nonces. The app role gets column-level update rights.

## What this cannot protect against

The agent supplies the payment terms. A hijacked agent can name its own wallet as the seller and take money up to the mandate's limits, and there is no chargeback on a blockchain. The limits, the $1 ceiling and first-time-seller escalation are the only bounds. Revoking a mandate does not cancel a payment already signed.

## Tests

Real PostgreSQL. Each refusal reason; signature verified by the simulated facilitator; a tampered amount or recipient fails verification; concurrent payments cannot pass a daily limit; same key repeated and concurrently; failure at each step leaves no signature without a hold; paid is billed once; unused is freed only after expiry; chain unavailable frees nothing; payment used in the last second is billed; balances match entries.

## Constraints

No commits, pushes or branch changes by the implementer. Money is integer micro-dollars.

## Left to the builder

File layout, table and route details, error bodies, how request authentication is shared with the gatekeeper.
