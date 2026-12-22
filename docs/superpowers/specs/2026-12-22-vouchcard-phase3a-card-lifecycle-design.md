# VouchCard Phase 3, part 1: card lifecycle

Status: order and scope approved 2026-12-22; this document awaits review.

Items marked **(call)** were filled in while writing and were not discussed. Check those.

## Intent

Phase 2 places a hold when a charge is approved and nothing ever closes it, so each purchase ties up credit for good. This part carries a charge through to its end: captured, cancelled, refunded or expired. It is the first of three Phase 3 pieces; x402 micro-payments and then statements follow, each with its own design.

## Goals

- A common issuer interface, with a simulated issuer as its only implementation for now.
- Settlement events: capture (full, partial, multiple), reversal and refund.
- Refunds in the ledger.
- A Temporal job that releases holds nobody captured, and clears up authorizations interrupted by a crash.

## Non-goals

A real card issuer, x402/MPP, statements, disputes and chargebacks, interchange and fees, alerting or a review screen for flagged items, moving the ten-minute approval expiry into Temporal, repairing clearances stuck in `PROCESSING`, currencies other than USD.

## Anti-goals

- A settlement that has happened at the network but is missing from the ledger.
- One event posting twice.
- An expiry or a reversal that frees money already captured.

## Approaches

For releasing uncaptured holds:

| Option | Trade-off |
|---|---|
| **A. One scheduled Temporal job that sweeps the database (chosen, call)** | Nothing to start at authorization time, so the card path is untouched and no hold can be missed. Also finds holds left by a crash. A release can be late by one sweep interval. |
| B. One Temporal workflow per hold with a timer | Exact timing, but starting it can fail after the hold commits, so a sweep is needed anyway. |
| C. A plain timed task, no Temporal | Fewest moving parts, but approval timeouts and statements need durable workflows later. |

For where settlement events are received: a new `apps/settlement-service` **(call)**, rather than the authorization service, so settlement work never competes with the 100 ms card path.

## Layout

- `packages/rail-adapters`: the issuer interface (verify a signed webhook, turn its body into a normalized authorization or settlement event) and the simulated issuer. The authorization service uses it too; its request format and behaviour do not change.
- `apps/settlement-service`: `POST /webhooks/issuer/events`.
- `temporal/workflows`: the sweep workflow, its activities and the worker.

## Settlement events

Signed like authorizations (HMAC-SHA256 over timestamp and raw body, same secret) **(call)**. Strict validation, no free text stored. Every event has an event ID, a card token, an amount in cents (above zero) and, except where noted, the authorization's transaction ID.

| Event | Effect |
|---|---|
| `capture` (`final`, default true) | Captures from the hold. Partial and repeated captures work as the ledger already defines; any excess over the hold is taken from available credit and flagged. |
| `reversal` | Releases the stated amount of the remaining hold, or all of it if no amount is given (the one event where amount is optional). Never touches captured money; an amount above what remains releases what remains **(call)**. |
| `refund` (authorization ID optional) | Returns money to the credit line. |

**Unmatched and odd cases**

- A capture with a known card but no matching approval (unknown or declined authorization) is force-posted against that card's mandate and flagged. The money has moved.
- A capture after the hold was released or expired goes through the same hold, which draws it from available credit and flags it.
- A capture or reversal for an authorization still `PENDING` or not yet seen **closes it first**: it is recorded as declined, so it can no longer place or keep a hold, and if it arrives later it is declined **(call)**. A capture is then posted once: from the hold if one was already placed, otherwise force-posted. The unique transaction ID in `card_transactions` settles the race between the two services.
- Spend limits therefore count each purchase once.
- An unknown card token cannot be tied to an organization. The event is stored as `UNMATCHED`, acknowledged and left for a person.

**Delivery**

- Each event is recorded once per provider and event ID. A redelivery returns the first answer; the same ID with different content is refused with 409.
- The service answers 200 only after the ledger has posted. On any failure it answers 5xx so the issuer sends it again. Unlike authorization, nothing is ever declined here.
- A crash between posting and recording is safe: ledger operations are keyed by the event ID, so the redelivery posts nothing new.

## Refunds in the ledger

New operation `REFUND`: receivables → available, keyed by the refund's event ID. Never refused.

**A refund larger than what is owed** (the customer already repaid) leaves receivables negative: the customer has a credit balance, and available credit is above the limit by that amount until it is spent **(call)**. This relaxes the database rule that receivables are never negative. The invariant limit = available + holds + receivables still holds.

A refund does **not** give back the mandate's daily or monthly budget **(call)**, so an agent cannot buy and refund in a loop to spend past it.

## Expiry and clean-up

A Temporal schedule runs every 15 minutes **(call)**:

1. Holds still open seven days after creation **(call)** have their remainder released.
2. Authorizations still `PENDING` after five minutes **(call)** are declined and any hold they placed is released. This closes the Phase 2 gap where a crashed webhook left a hold until the issuer retried.

Each release uses a fixed key per hold, so running twice is harmless. A hold captured or closed in the meantime is left alone. One failing item does not stop the rest.

## Data

New migration; earlier ones are not edited.

- `card_events`: provider, event ID (unique together), type, fingerprint, organization (empty when unmatched), authorization ID, amount, outcome, ledger transaction ID, payload, time.
- `credit_balances`: drop the non-negative rule for receivables only.
- The service database role gets only the new rights it needs.

## Tests

Real PostgreSQL. Temporal behaviour is tested with the SDK's time-skipping test server.

- Each event type; partial then final capture; over-capture; capture after release and after expiry; capture with no approval; unknown card.
- Reversal: full, partial, over the remainder, after capture, while `PENDING`, before the authorization.
- Capture while `PENDING` (with and without a hold) and before the authorization, including concurrently with it: posted once, counted once.
- Refund: below and above what is owed; budget not restored.
- Same event repeated and concurrently; same ID changed; ledger or database failure answers 5xx and the redelivery posts once.
- Sweep: expires only old open holds; resolves stale `PENDING` rows; races with a capture; running twice.
- Balances match the sum of entries after every case.

## Constraints

No commits, pushes or branch changes by the implementer. Money is integer micro-dollars; decimal strings in JSON.

## Left to the builder

File layout, names, event field names, route error bodies, how Temporal is added to `docker-compose.yml`.
