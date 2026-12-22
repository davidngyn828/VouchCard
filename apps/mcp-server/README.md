# VouchCard MCP server

Gives one AI agent these tools over MCP (stdio): `list_active_mandates`, `check_credit_headroom`,
`request_payment_clearance`, `check_payment_clearance`, `pay_x402_resource`, `autofill_checkout` and
`execute_tokenized_checkout`.

The last two pay a cleared purchase through the enclave proxy (`apps/enclave-proxy`), which has its own
browser. The agent never sees a card number, and gets back only `paid`, `declined` or `not_attempted` with
reasons, or `unknown`.

The server holds only the agent's key. It never holds a principal's key or the wallet key, and no tool
approves a purchase or changes a mandate or limit.

To run everything and try these tools with one command each, see "Getting started" in the [root README](../../README.md). What follows is the manual way.

## Settings

| Variable | Meaning |
|---|---|
| `VOUCHCARD_ORG_ID`, `VOUCHCARD_AGENT_DID` | Who the agent is |
| `VOUCHCARD_AGENT_KEY_FILE` | The agent's Ed25519 private key (PKCS8 PEM) |
| `VOUCHCARD_GATEKEEPER_URL` | Default `http://127.0.0.1:4001` |
| `VOUCHCARD_PAYMENT_URL` | Default `http://127.0.0.1:4004` |
| `VOUCHCARD_PROXY_URL` | Default `http://127.0.0.1:4007` |
| `VOUCHCARD_LOCAL_HOSTS` | `host:port` pairs that may be paid without https, for local testing |

## The proxy's settings

| Variable | Meaning |
|---|---|
| `PROXY_SHOPS` | Shops it may pay, as origins (`https://shop.example`), comma separated. Empty: it pays nothing |
| `PROXY_PROCESSORS` | Payment processors whose frames may hold the card fields, or receive the form |
| `CARD_ISSUER_URL` | Default `http://127.0.0.1:4008`, the simulated issuer |
| `CARD_REVEAL_SECRET` | Shared with the issuer |
| `PROXY_DATABASE_URL` | A database user that can only read (`vouch_proxy`) |
| `REDIS_URL` | |

`http` is accepted only for shops on this machine. The proxy will not start with `DEBUG=pw:…` or `PWDEBUG`,
which would make the browser library print card numbers.

A checkout page can be paid only if it states its total as `itemprop="totalPrice"` with `priceCurrency` USD,
and marks its card fields `cc-number`, `cc-exp` and `cc-csc` inside a form.

A shop you list receives the card number, as with any card payment. A dishonest one can use it once, up to the
cleared maximum, under the cleared merchant name, within five minutes. List only shops you would give a card to.

If something was sent and no charge turns up, the answer is `unknown`; once the clearance has run out it is
`declined` with `NOT_CHARGED`. A charge approved and then taken back is `declined` with `REVERSED`.

## Trying it locally

**This trial does not contain an agent with a shell on the same machine: the local database and service
secrets are within its reach. A real boundary needs the services on another machine or account.**

1. Start PostgreSQL and Redis (`pnpm db:up`), set the values in `.env.example` in each terminal, and prepare the
   database once: `pnpm --filter @vouchcard/db setup:local`.
2. Start the services, each in its own terminal:
   - `VERIFIER=fake pnpm --filter @vouchcard/intent-gatekeeper start` (approves every cart: local only)
   - `WALLET_PRIVATE_KEY=0x$(openssl rand -hex 32) pnpm --filter @vouchcard/payment-service start`
     (a throwaway key: never fund it, the chain here is simulated)
   - `pnpm --filter @vouchcard/mcp-server demo:seller`
   - For card purchases, also:
     - `pnpm --filter @vouchcard/jit-auth-engine start`
     - `pnpm --filter @vouchcard/settlement-service start`
     - `pnpm --filter @vouchcard/card-simulator start` (test card numbers, kept in memory only)
     - `pnpm --filter @vouchcard/card-simulator demo:shop`
     - after step 3, the proxy:
       `set -a; . ./.vouchcard-demo/proxy.env; set +a; pnpm --filter @vouchcard/enclave-proxy start`
       (first time: `pnpm --filter @vouchcard/enclave-proxy exec playwright install chromium`)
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
6. Decide the waiting purchase yourself: `pnpm --filter @vouchcard/mcp-server demo:approve <clearanceId>`, or in
   the web console with a passkey (`apps/web-console/README.md`).

7. Ask the agent to buy something for $20 from `Acme Supplies` at `http://127.0.0.1:4009`, then to check out at
   `http://127.0.0.1:4009/checkout?total=20.00` (or, without a browser,
   `http://127.0.0.1:4009/token-checkout?total=20.00`).

To start again, remove `.vouchcard-demo/` and run `claude mcp remove vouchcard`.
