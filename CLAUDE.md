# VouchCard

Intent-scoped credit for autonomous AI agents: humans sign mandates, and agents can only spend within them. Cards and machine micro-payments draw on one credit line.

## Rules for working here

- Never `git commit`, `push`, create or switch branches. Give the user the commit message instead.
- Money is `bigint` micro-dollars (1 USD = 1_000_000); decimal strings in JSON; no floating point. Only USD so far.
- Ledger invariant: limit = available + holds + receivables.
- Ledger tests run against real PostgreSQL. No database mocks.

## Stack

TypeScript (ESM, strict), pnpm workspaces, Turborepo, Drizzle ORM, PostgreSQL 17, Redis 8, Fastify, Temporal, Vitest. Later: MCP, Next.js.

## Layout

| Path | Purpose | Status |
|---|---|---|
| `packages/mandate-dsl` | Signed mandate schema and rule evaluation | Phase 1 |
| `packages/db` | Schema, migrations, database invariants | Phase 1 |
| `apps/ledger-service` | Double-entry credit ledger | Phase 1 |
| `packages/unlock-store` | Redis unlocks and merchant matching | Phase 2 |
| `apps/settlement-service` | Captures, reversals and refunds | Phase 3 |
| `apps/payment-service` | Signs x402 payments against a mandate | Phase 3 |
| `apps/billing-service` | Statements and bank repayments | Phase 3 |
| `packages/statements` | Issues monthly statements and their status | Phase 3 |
| `packages/request-auth` | Signed agent and principal requests | Phase 3 |
| `apps/api-gateway` | The console's back end: passkeys, sessions, reads and mandates | Phase 5 |
| `apps/intent-gatekeeper` | Async semantic check of cart against mandate | Phase 2 |
| `apps/jit-auth-engine` | Card authorization webhook | Phase 2 |
| `apps/mcp-server` | Agent-facing tools over MCP, and a local trial | Phase 4 |
| `apps/enclave-proxy` | Pays at listed shops without showing the agent a card | Phase 4 |
| `apps/card-simulator` | Simulated card issuer and demo shop | Phase 4 |
| `apps/web-console` | Approvals and mandates, signed with a passkey | Phase 5 |
| `packages/rail-adapters` | Issuer interface and simulated issuer; x402 formats, signing and simulated chain | Phase 3 |
| `temporal/workflows` | Stale-hold sweep, x402 billing and monthly statements | Phase 3 |
| `packages/chaos` | Tests only: stops, kills and starves the services, then checks the books | Phase 5 |
| `apps/local-run` | `pnpm start`, `pnpm account` and `pnpm demo` on your own machine | Phase 6 |

## Subsystems

- **Mandates:** Ed25519-signed, deterministic bounds (per transaction, daily, monthly, MCCs, currency, expiry), a natural-language objective and an escalation policy.
- **Two-phase intent-to-auth:** LLM verification happens only in the asynchronous pre-authorization, which writes a short-lived scoped unlock. The card webhook makes no LLM calls and targets under 100 ms internally.
- **Ledger:** append-only double-entry with idempotency keys and row locking. Holds, partial and multi-capture, release, micro debit, repayment, force-post.
- **Credentials:** raw PAN/CVV never reaches agent context or logs. Agents get opaque tokens, or the enclave proxy fills card fields out of band.
- **Micro rail:** HTTP 402 (x402/MPP) charges post to the same credit line.
- **Disputes:** each transaction keeps an evidence package (signed mandate, cart, verdict, trace ID, approval).

## Phases

1. Ledger and mandate DSL
2. Intent gatekeeper and JIT auth engine
3. Issuer adapters, x402 rail, Temporal workflows
4. MCP server and enclave proxy
5. Web console and chaos testing
6. Easy to run and show

Specs and plans are in `docs/superpowers/`.
