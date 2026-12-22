# VouchCard Phase 4, part 2: enclave proxy and checkout

Status: draft, 2026-12-22.

Items marked **(call)** were filled in while writing and were not discussed. Check those.

## Intent

An agent can get a card purchase cleared but cannot pay for it. This part pays a cleared purchase on a shop's checkout page without the agent ever seeing a card number, even when the page is trying to manipulate the agent.

## Goals

- A cleared purchase can be paid on a web checkout page, filled by a browser the agent cannot see.
- A cleared purchase can be paid at a shop that accepts the card token directly (tokenized checkout).
- The charge goes through the existing authorization and capture webhooks, so it lands on the ledger like any card charge.
- A user can try it on their own machine with the demo from part 1.

## Non-goals

Real cards, a real issuer or shops. PCI certification. Building a cart or logging in to a shop. Arbitrary checkout pages (only ones that mark their fields the standard way). 3-D Secure, CAPTCHAs, saved or reusable cards, refunds from the tool.

## Anti-goals

- A card number or security code in anything the agent can read, in any log, or in the database or Redis.
- A card number typed on a site other than the cleared shop (which must be one the user listed) or a listed payment processor.
- One clearance paying twice.
- Text from the shop's page reaching the agent.

## Constraints

No commits, pushes or branch changes by the implementer. Money is `bigint` micro-dollars. TypeScript, same stack. No test calls the Anthropic API.

## Approaches

| Option | Trade-off |
|---|---|
| **A. The proxy has its own browser (chosen)** | The agent cannot see the page. A cart that lives only in the agent's browser does not carry over, so the checkout link must identify it. |
| B. The proxy fills the agent's browser (the original spec) | Works with any cart, but the agent can read the number back from the page. |
| C. The agent shops inside the proxy's browser | Carts just work, but it is much bigger, and every tool must be kept from leaking the number. |

## Parts

**Enclave proxy** (`apps/enclave-proxy`): a separate process with its own browser (Playwright and Chromium **(call)**). Its settings list the shops it may pay, by web origin; the user adds them, the agent cannot, and with an empty list it pays nothing **(call)**. It takes agent-signed requests, reads the clearance and card token from the database (read only) and gets the card number from the issuer.

**Simulated issuer** (`apps/card-simulator`): issues test card numbers and stands in for the card network. It keeps them **in memory only** **(call)**: a number is made when first asked for, so none is ever stored. It reveals a number only to the proxy, under a shared secret. A shop charges a number or a token through it; it sends the authorization webhook, and on approval the capture.

**Mock shop**: a demo checkout page, and a token endpoint, that charge through the simulated issuer. The demo setup lists it in the proxy's settings.

**MCP server**: two new tools.

**Authorization webhook** (existing): when it refuses a charge on a known card before creating a card transaction (no unlock, over the maximum, wrong merchant, card closed, unlock in use, timed out), it also records the refusal and its reasons **(call)**. It goes in a new table of its own, so statements, settlement and the sweep read what they read today. Recording is best-effort and never changes the answer.

## Tools

Both take a clearance identifier and a checkout address, and return only `paid`, `declined` with reasons, `not attempted` with a reason, or `unknown` **(call)**. The outcome is read from VouchCard's own records (the card transaction, or the recorded refusal), never from the page. An approved charge is `paid`; with no record it is `unknown`.

- `autofill_checkout`: the proxy opens the address, fills the card and submits.
- `execute_tokenized_checkout`: the proxy sends the card token to the shop's address. No browser **(call: the request shape is ours, as there is no standard)**.

## Before anything is typed or sent

- The clearance is this agent's, approved, not expired, and its card unused.
- The address is on a listed shop's origin, and that is also the origin of the merchant address in the cleared request. Otherwise it is `not attempted`, and nothing is typed or sent. `https` only, except a listed shop on this machine, for testing.
- A clearance for an unlisted shop can still be approved; the proxy just will not pay it.
- The page has not moved to another origin. Card fields are filled only in that origin, or in a frame from a payment processor the operator listed **(call)**. The agent cannot add to the list.
- The page states a total in US dollars in standard markup (`itemprop="totalPrice"`, `priceCurrency`), no higher than the cleared maximum **(call)**. A page without one is refused. This is an early check; the authorization webhook still decides.
- The fields are marked with the standard `autocomplete` values (`cc-number`, `cc-exp`, `cc-csc`).

## Keeping the number in

- From the first keystroke the browser reaches only the shop's origin and the listed processors: other requests and navigations, redirects included, are blocked, and a form that posts elsewhere is refused **(call)**. The browser library's request routing does not see redirects, so the plan must block them another way. A shop that needs outside files at that moment may fail to check out.
- A fresh browser context for each checkout, destroyed afterwards. No screenshots, video, traces, network recording or console forwarding.
- Errors from the browser library quote what was typed, so they are never logged or returned; only fixed messages.
- Results are built from fixed words and reason codes.

## One payment per clearance

Just before typing or sending, the proxy sets a "sent" marker for the clearance in Redis, only if none exists **(call)**. It holds no card data and outlasts the unlock, so a restart or a concurrent call cannot send the number or token again; later calls get the recorded outcome or `unknown`. If Redis cannot be reached, nothing is sent. The clearance's unlock lasts five minutes; with no live unlock the answer is the recorded outcome or `not attempted`.

## What bounds a dishonest shop

A listed shop's page receives the number, as with any card payment. It can use it once, up to the cleared maximum, under the cleared merchant name, within five minutes.

## Tests

Real PostgreSQL, Redis, a real headless browser, the real webhooks. A charge lands on the ledger. After each path, search every tool result, log line, database row and Redis value for the card number. Refusals: unlisted shop (both tools), empty list, wrong origin, redirect off origin, frame from an unlisted origin, total over or missing, fields missing, another agent's clearance, expired, already paid. Concurrent calls pay once, and so does a call after a proxy restart. A form or redirect to another origin receives no number. Each early refusal comes back as `declined` with its reason. A page that echoes the number or shows instructions to the agent reaches neither.

## Left to the builder

File layout, route shapes, ports, timeouts, test card number range.

## Changes after review (2026-12-22)

- `declined` ends the card's unlock first, so nothing can charge after it has been said.
- When the proxy cannot tell whether it sent, the answer is `unknown`, not `not attempted`.
- Once a clearance has run out with nothing on record, the answer is `declined` (`NOT_CHARGED`). A charge approved and reversed uncaptured is `declined` (`REVERSED`).
- The proxy connects as its own database user, which can only read.
- Before typing, a page can reach the shop, the listed processors and public addresses, no other local one.
