# VouchCard console

Where the owner of a credit line approves or rejects waiting purchases, and creates, replaces and revokes
mandates. Every change needs a passkey touch.

## Trying it locally

The quick way is `pnpm start` and `pnpm demo`: see "Getting started" in the [root README](../../README.md). The steps below start each part by hand.

Open it as `http://localhost:3000`: passkeys do not work on an IP address.

1. Start PostgreSQL and Redis (`pnpm db:up`), set the values in `.env.example` in each terminal, and prepare
   the database once: `pnpm --filter @vouchcard/db setup:local`.
2. Start the gatekeeper: `VERIFIER=fake pnpm --filter @vouchcard/intent-gatekeeper start`
   (approves every cart: local only).
3. Make a demo organization, once: `pnpm --filter @vouchcard/mcp-server demo:setup`
   (see `apps/mcp-server/README.md`).
4. Start the gateway: `pnpm --filter @vouchcard/api-gateway start`.
5. Start the console: `pnpm --filter @vouchcard/web-console start`.
6. Get a registration code: `pnpm --filter @vouchcard/api-gateway passkey:code`. It is good for 10 minutes.
7. Open `http://localhost:3000`, register a passkey with the code, and sign in.
8. Have an agent ask for something over $50 (the MCP server, or step 5 of its README), and decide it here.

## Settings

| Variable | Service | Meaning |
|---|---|---|
| `GATEWAY_DATABASE_URL` | gateway | `vouch_gateway`, the only user that can add passkeys |
| `REDIS_URL` | gateway | |
| `CONSOLE_ORIGIN` | gateway | Default `http://localhost:3000`. Passkeys are bound to its host name |
| `GATEKEEPER_URL` | gateway | Default `http://127.0.0.1:4001` |
| `PORT`, `HOST` | gateway | Default `127.0.0.1:4010` |
| `GATEWAY_URL` | console | Default `http://127.0.0.1:4010` |

## What it does not protect against

- The console's server supplies the code that shows you the purchase, and a passkey prompt does not say what
  you are signing. A compromised console server could show one thing and have you sign another.
- Anyone who can write to the database, or run the code command, can register a passkey. An agent with a
  shell on the same machine can do both.
- The command-line approval and Ed25519 mandates still work, so a principal's key file is still a way to sign.
