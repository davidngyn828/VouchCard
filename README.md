# VouchCard

Intent-scoped credit for autonomous AI agents. See `CLAUDE.md` for the architecture.

## Phase 1

- `packages/mandate-dsl`: Ed25519-signed mandates and deterministic rule evaluation.
- `packages/db`: ledger schema, with append-only and balance rules enforced by PostgreSQL.
- `apps/ledger-service`: credit limits, holds, captures, releases, micro debits, repayments and force-posts, as an in-process module.

## Running the tests

Needs Node 24, pnpm and Docker.

```sh
pnpm install
pnpm db:up
pnpm test
pnpm typecheck
```

The database role `vouch_app` is created without a password. The tests set a local one; any other environment must set its own with `ALTER ROLE vouch_app PASSWORD ...`.
