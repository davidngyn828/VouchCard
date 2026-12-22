# VouchCard Phase 6: easy to run and show

## Intent

Let someone go from a fresh clone to watching an agent's purchases in the console, without reading nine sets of instructions. Today that takes up to nine terminals, several manual steps and a fixed demo account.

Chosen ahead of two other directions, real providers in test mode and readiness to host, because both go better once anyone can start the system and watch a purchase go through.

## Goals

- One command starts the databases, every service and the web console, and one action stops them.
- A person can set up their own account from the command line: organization, credit limit, agent, keys and a first mandate, then register a passkey in the console.
- A guided demo plays one story that can be followed in the console.
- The README covers all of it, including the web console.

## Non-goals

- Hosting, HTTPS, or anything reachable from another machine.
- Real card issuers, banks, blockchains or money.
- Creating accounts from the console.
- Production process supervision: restarting crashed services, log rotation, alerting.

## Anti-goals

- Weakening a safety rule for convenience. The approval key's passphrase is still typed at a terminal, with no flag or variable for it. Approvals in the console still need a passkey touch. The demo agent never holds the principal's key.
- A "local" shortcut that can be used in production. Nothing here runs with `NODE_ENV=production`.
- A command that says it started when a part of it did not.
- Writing over an existing account or its keys.

## Constraints

- Existing services, ports and environment variables stay as they are.
- Everything listens on this machine only.
- No secrets in the repository. Generated keys go in git-ignored folders, readable by their owner only.
- No test calls the Anthropic API.
- Whoever builds this runs no Docker commands. Tests and trial runs use PostgreSQL and Redis installed directly on this machine (a temporary PostgreSQL 15, though the project uses 17) and Temporal's test server. The path that starts the databases with Docker is checked by the owner.

## The three commands

**`pnpm start`**

1. Uses the databases and Temporal that already answer at the configured addresses. For any that do not, starts it with the existing Docker Compose file.
2. Applies migrations and sets the local database passwords, as `setup:local` does.
3. Starts every service, the Temporal worker, the demo seller, the demo shop and the console.
4. Says it is ready only once each one answers, and prints the console's address.
5. If one fails to start or exits later, says which, shows the end of its log and stops the rest. A port already in use is named before anything starts.
6. Ctrl+C stops what this command started, databases included, and leaves alone what was already running. Stored data is kept.

Settings come from the environment, with the local defaults from `.env.example` for anything unset. Each service's output goes to its own log file. Without `ANTHROPIC_API_KEY` the cart check is the fake one, and the command says so plainly: every cart passes it, though the mandate's rules still apply. The payment wallet is a throwaway key made for the run.

**`pnpm account`**

Asks for a name, a credit limit, the mandate's limits and a passphrase, with defaults offered for all but the passphrase. Writes the keys and the agent's MCP settings to a git-ignored folder, one per account. Ends by printing a one-time passkey code and where to enter it. It needs the databases running, and says so if they are not.

**`pnpm demo`**

Needs `pnpm start` running. Makes the demo account the first time. A script plays the agent through this story, pausing before each step to say what to look for in the console:

1. A small purchase within the mandate: approved, paid at the demo shop, captured.
2. A purchase over the approval threshold: waits for the person, who approves or rejects it in the console with their passkey.
3. A purchase the mandate forbids: denied, with the reason.
4. A micro-payment to the demo seller, billed by the background job.

The script ends by pointing to the ledger and the evidence pages for what just happened. It can be run again.

The demo shop checkout needs the browser the enclave proxy uses. If it is not installed, `pnpm start` says how to install it.

## Approaches

| Approach | Trade-off |
|---|---|
| **A small launcher of our own that runs the services as ordinary processes (chosen)** | No new dependency; can check that each part is ready and explain failures. It is code we maintain. |
| Every service in Docker Compose | One familiar tool, but needs an image per service, is slow while editing, and could not be tested by the builder. |
| An off-the-shelf process runner | Little code, but it starts things without knowing whether they are ready, and the setup steps still need scripts around it. |

## Done means

- From a clone with dependencies installed, `pnpm start` then `pnpm demo` reaches the end of the story, with one approval made in the console.
- Each failure above (a port in use, a service that will not start, a missing browser) produces a message naming it.
- The launcher, account setup and demo story have automated tests, run by `pnpm test`.

## Left to the builder

Where the code lives, how readiness is checked, the folder and log layout, the wording, and the exact amounts in the demo.
