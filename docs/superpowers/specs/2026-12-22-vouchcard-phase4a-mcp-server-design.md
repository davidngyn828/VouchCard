# VouchCard Phase 4, part 1: MCP server

Status: draft, 2026-12-22.

Items marked **(call)** were filled in while writing and were not discussed. Check those.

## Intent

An AI agent such as Claude cannot yet use VouchCard: every service expects signed HTTP requests. This part gives the agent a small set of tools to see what it may spend, get a purchase cleared and pay for HTTP 402 resources. A hijacked agent should find nothing worth stealing and no way around its mandate.

Phase 4 is in two parts. This is the first. The second is the enclave proxy and the checkout demo.

## Goals

- An MCP server that runs next to one agent and offers: list mandates, check headroom, request clearance, check clearance, pay for a resource.
- The agent can ask about its own mandates and what it can still spend.
- A user can try the whole thing on their own machine with a real MCP client **(call)**.

## Non-goals

Card numbers, checkout filling and the tokenized-checkout tool (part 2). A screen for approvals (Phase 5). A hosted or multi-agent server. Public API gateway. MPP. Real chain, real sellers, real issuer.

## Anti-goals

- A card token, payment signature or private key in anything the agent can read from a tool.
- A repeated or retried call that pays twice.
- A tool that approves anything, or changes a mandate or limit.
- Money rounded or handled as floating point.

## Constraints

No commits, pushes or branch changes by the implementer. Money is `bigint` micro-dollars. TypeScript, same stack as the rest. No test calls the Anthropic API. The chain is simulated, so the wallet stays unfunded and the only seller that can be paid properly is a local simulated one.

## Approaches

| Option | Trade-off |
|---|---|
| **A. A local server per agent, over stdio (chosen)** | Holds only that agent's key. Each agent's machine has to run and update it. |
| B. One hosted server for many agents | Easy to update, but must hold or stand in for every agent's key. |
| C. No server; the agent calls the HTTP services itself | Nothing new to run, but the agent holds the key and sees card tokens and payment signatures. |

## The server

A new `apps/mcp-server`. It is told the service addresses, the organization, the agent's identity and where the agent's private key is **(call: environment variables, key read from a file)**. It never holds a principal's key or the wallet key. It talks only to the existing services, never to the database.

An agent with a shell on the same machine could read the key file. That gets it nothing beyond what the key already allows: spending within the mandate.

## Tools

Tool names follow the original spec **(call)**: `list_active_mandates`, `check_credit_headroom`, `request_payment_clearance`, `check_payment_clearance`, `pay_x402_resource`.

Amounts in tool inputs and outputs are decimal dollar strings such as `"12.34"` or `"0.004"`, converted exactly to micro-dollars **(call)**. More than six decimal places is an error.

### list_active_mandates

The agent's mandates that are neither revoked, expired nor replaced: identifier, objective, per-purchase, daily and monthly limits, blocked and allowed merchant categories, expiry, whether micro-payments are allowed, and when a purchase needs approval.

### check_credit_headroom

For each mandate: left today and left this month, and two figures for the largest amount that would clear right now **(call)**:

- **Card purchase:** the largest cart total. Authorization checks the total plus 3% against the per-purchase, daily, monthly and available-credit limits, so this is the least of those, less that margin.
- **Micro-payment:** the least of the same limits and the $1 ceiling, with no margin; zero if the mandate does not allow micro-payments.

Either may still need approval or be refused for its category, merchant or cart. The organization's limit and balances are not shown **(call)**. It is information only; a later purchase can still be refused.

### request_payment_clearance

Takes a purchase identifier chosen by the agent, the mandate, merchant name and address, category, cart lines, tax, shipping, total and trace identifier. Returns approved, denied or waiting for the principal, with reasons and the maximum amount. The card token is removed before the agent sees the answer. The same purchase identifier with the same cart returns the same clearance; with a different cart it is an error.

### check_payment_clearance

The current state of one of the agent's own clearances. It returns at once; it does not wait for the principal.

### pay_x402_resource

Takes a purchase identifier, the mandate, an address, and optionally a method (GET or POST) and body **(call)**. The server requests the resource. If the answer is free, it is returned. If it is HTTP 402, the server asks the payment service to pay, repeats the request with the payment attached, and returns the content and the amount.

- Refusals (over the $1 ceiling, needs approval, outside the mandate, no credit) come back with their reasons. Nothing is sent to the seller.
- Repeating a purchase identifier returns the earlier result, or finishes it with the same payment. It never creates a second payment. After the server restarts, a reused identifier may be refused rather than answered **(call)**.
- If the seller takes the payment header and answers with an error, the agent is told it failed and may or may not be charged: the billing job settles that from the chain.
- Only `https` addresses, not private or local ones, except ones the user lists for local testing. Redirects are not followed **(call)**.
- The content is untrusted text from a stranger and is labelled so. Text only, size capped. A response that echoes the payment header is withheld **(call)**.

## Service changes

The gatekeeper gains agent-signed reads for the agent's own mandates and headroom **(call: there, not a new service)**. The ledger gains the matching read, using the same spend arithmetic as authorization so the two cannot disagree. No schema change is expected.

## Trying it locally (all **(call)**)

- A setup script that creates a demo organization, principal, agent and mandate, and writes the agent's configuration.
- A simulated x402 seller.
- A separate command the principal runs to approve or reject a waiting clearance. It is not reachable from the MCP server. The principal's key is stored encrypted, and the command asks for the passphrase at the terminal, so an agent with a shell cannot approve its own purchase with it.
- The instructions say plainly that this trial does not contain an agent with a shell on the same machine: the local database and service secrets are within its reach. A real boundary needs the services on another machine or account.
- Instructions for connecting the server to Claude Code.

## Failures

A service that is down or errors gives the agent a short message saying whether retrying with the same purchase identifier is safe. Nothing is retried silently with a new one. Logs go to standard error and never contain keys, card tokens, payment headers or response bodies.

## Tests

Against the real services with real PostgreSQL and Redis, and a fake verifier. The tools through a real MCP client. No secret appears in any tool result or log. Repeated and concurrent payment calls pay once. Each refusal reason. Another agent's clearance and mandates are invisible. Headroom matches what authorization then allows: each "largest amount" clears and one micro-dollar more (card: the next total whose amount with margin exceeds the limit) does not. A hostile seller: redirect, private address, huge or echoing response.

## Left to the builder

MCP library and version, file layout, route shapes, error wording, size cap.
