# VouchCard MCP server

Gives one AI agent these tools over MCP (stdio): `list_active_mandates`, `check_credit_headroom`,
`request_payment_clearance`, `check_payment_clearance` and `pay_x402_resource`.

The server holds only the agent's key. It never holds a principal's key or the wallet key, and no tool
approves a purchase or changes a mandate or limit.

## Settings

| Variable | Meaning |
|---|---|
| `VOUCHCARD_ORG_ID`, `VOUCHCARD_AGENT_DID` | Who the agent is |
| `VOUCHCARD_AGENT_KEY_FILE` | The agent's Ed25519 private key (PKCS8 PEM) |
| `VOUCHCARD_GATEKEEPER_URL` | Default `http://127.0.0.1:4001` |
| `VOUCHCARD_PAYMENT_URL` | Default `http://127.0.0.1:4004` |
| `VOUCHCARD_LOCAL_HOSTS` | `host:port` pairs that may be paid without https, for local testing |

## Trying it locally

**This trial does not contain an agent with a shell on the same machine: the local database and service
secrets are within its reach. A real boundary needs the services on another machine or account.**

1. Start PostgreSQL and Redis (`pnpm db:up`), and set the values in `.env.example` in each terminal.
2. Start the services, each in its own terminal:
   - `VERIFIER=fake pnpm --filter @vouchcard/intent-gatekeeper start` (approves every cart: local only)
   - `WALLET_PRIVATE_KEY=0x$(openssl rand -hex 32) pnpm --filter @vouchcard/payment-service start`
     (a throwaway key: never fund it, the chain here is simulated)
   - `pnpm --filter @vouchcard/mcp-server demo:seller`
   - Optional: the Temporal worker, if payments should be billed.
3. `pnpm --filter @vouchcard/mcp-server demo:setup` and choose a passphrase of at least
   12 characters; a few random words are harder to guess than a short mix of symbols. This writes
   `.vouchcard-demo/`: a demo organization with $1,000 credit and a mandate of $200 per purchase, $500 a
   day and $1,000 a month, with your approval needed over $50.
4. Add the server to Claude Code with the `vouchcard` entry from `.vouchcard-demo/mcp.json`:

   ```sh
   claude mcp add-json vouchcard "$(node -e 'console.log(JSON.stringify(require("./.vouchcard-demo/mcp.json").mcpServers.vouchcard))')"
   ```

5. Ask the agent to check its headroom, to pay for `http://127.0.0.1:4006/data`, and to buy something for $60.
6. Decide the waiting purchase yourself: `pnpm --filter @vouchcard/mcp-server demo:approve <clearanceId>`.

There is nothing to check out against yet: an approved card purchase stops there until part 2.

To start again, remove `.vouchcard-demo/` and run `claude mcp remove vouchcard`.
