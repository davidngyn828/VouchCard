# VouchCard Phase 5a: the console, acting with a passkey

## Intent

The person who owns a credit line approves or rejects waiting purchases, and creates, replaces and revokes mandates, in a web page instead of at a command line. The agent must not be able to do any of this for them, so every such action needs a passkey touch.

## Phase 5 in parts

5a (this document): acting. 5b: watching (live stream, ledger explorer, credit chart, dispute viewer). 5c: chaos testing.

## Goals

- Sign in with a passkey, and see the credit line: limit, available, held, owed.
- See purchases waiting for approval, with what the agent wants to buy and why it stopped, and approve or reject each.
- See mandates (live, revoked, expired); create, replace and revoke them.
- Register, list and remove passkeys.
- No service holds a key that can sign for the person.

## Non-goals

Live stream, ledger explorer, charts, dispute viewer (5b). Chaos testing (5c). Staff access across organizations. Creating organizations, principals or agents. Notifications. Statements and repayments. Hosting and HTTPS deployment. A protection against someone who can write to the database.

## Approaches

| Option | Trade-off |
|---|---|
| **Passkey (chosen)** | A touch the agent cannot give. Needs a second signature type everywhere a mandate or approval is checked |
| Encrypted key in the browser | Reuses today's signatures; a malicious script in the page can use the key while unlocked |
| Key on the console's server | Least work; the server or anyone with the password can approve anything |

The user chose the passkey, which the Phase 1 design had put off to these screens.

## Parts

- `apps/web-console`: Next.js and Tailwind, at `http://localhost:3000`. It forwards `/api/*` to the gateway, so the browser talks to one origin. It has no database access.
- `apps/api-gateway`: Fastify, port 4010. Passkey registration, sign-in, sessions, the reads, mandate create and revoke. Uses the ledger library.
- `apps/intent-gatekeeper`: gains one route for a passkey decision. Approval logic stays where it is.
- `packages/mandate-dsl`: gains passkey verification, and a browser-safe export of the bytes that get signed.

## Signatures

**What is signed.** The browser computes SHA-256 of the same domain-separated bytes signed today, from the values it is showing, and uses it as the WebAuthn challenge:

- mandate: `vouchcard:mandate:v1\n` + canonical mandate
- approval or rejection: `vouchcard:approval:v1\n` + canonical `{clearanceId, requestHash, maxMicros, decision}`
- revocation (new): `vouchcard:revoke:v1\n` + canonical `{mandateId}`
- passkey removal (new): `vouchcard:passkey-removal:v1\n` + canonical `{credentialId}`
- sign-in and registration: `vouchcard:signin:v1\n` or `vouchcard:register:v1\n` + the gateway's random value

The browser never signs bytes a server hands it as they are. Otherwise a compromised gateway could send an approval's hash as the sign-in challenge and use the answer as an approval.

**Checking.** One synchronous function on `node:crypto`: client data type is `webauthn.get`; challenge and origin match; the authenticator data's RP ID hash matches; the user-present and user-verified flags are set; the signature verifies with the stored key. ES256 only. It is synchronous and our own because the spend check verifies the mandate inside a database transaction.

**Storage.** New table `passkeys`: principal (a `principal_keys` row), credential id, public key, RP ID, origin, name, created, removed. Origin and RP ID come from the gateway's own settings (`http://localhost:3000`, `localhost`), never from what the browser sends, and are stored at registration, so no spending service needs new settings. A removed passkey's row stays, so its credential id can never be registered again.

**Database users.** A new `vouch_gateway` user has what the services' user has, and alone may add passkeys, mark one removed, and write registration codes. The other services only read passkeys, so none of them can give itself a way to sign for you. `setup:local` sets its local password.

**Signed mandate.** `{ mandate, signature }` as today, or `{ mandate, passkey: { credentialId, authenticatorData, clientDataJSON, signature } }`. Registration and every spend accept both. A passkey must belong to the mandate's principal. The spend check still accepts a removed passkey's existing mandates; registration, sign-in and decisions reject a removed passkey.

**Ownership.** Replacing or revoking a mandate requires being its principal. Today the ledger checks only the organization and agent, so another principal of the same organization could replace your mandate. This is fixed in the ledger, and the gateway checks it for revocation. Agents stay organization-wide.

## Passkeys and sessions

- A principal must already exist; for the local trial, `pnpm --filter @vouchcard/mcp-server demo:setup` makes one. `pnpm --filter @vouchcard/api-gateway passkey:code` reads the trial's `demo.json`, or takes organization and principal ids, and prints a one-time code: 128 random bits, stored hashed, valid 10 minutes, used up atomically. The console's "register" screen takes the code and creates the passkey with user verification required.
- Sign-in: the gateway gives a random one-use challenge; the passkey signs it. The session is in Redis, lasts 30 minutes, and is an HttpOnly, SameSite=Strict cookie. Requests that change something must also carry the console's origin.
- A session only reads. Every change needs its own passkey signature.
- Removing a passkey needs a touch and ends that passkey's sessions. A removed passkey can no longer sign in or sign anything, but mandates it signed stay valid until revoked; the screen lists them and says so. The last passkey cannot be removed, including by two removals at once.

## Deciding a purchase

The gatekeeper gains `POST /v1/intents/:id/passkey-decision` with `{ decision, passkey }`. It has no other authentication: the signature says who and what. It finds the passkey, then the clearance as that principal, verifies, and follows today's decision path (one decision only, budget and mandate rechecked, unlock issued). Every failure to identify or verify is the same 401, including a purchase that is not yours. The whole assertion is stored as the decision signature, so it can be checked again later. The gateway only forwards, and cannot make a decision of its own.

A purchase waits 10 minutes, then expires. An approval can still come back `DENIED` if the budget or mandate has changed, and the screen says why.

## Screens

- **Approvals** (home): the credit line, then each waiting purchase: merchant name and full URL, lines, tax, shipping, total, the most that can be charged, the reasons it stopped, the verifier's verdict, the mandate's objective, time left. Approve and Reject, each with a touch. Refreshes every few seconds and leaves out anything past its time. The gateway reads these itself; today's responses carry neither the verdict nor the objective.
- **Mandates:** the list with what each allows and has spent. Create or replace: agent, per-purchase, daily and monthly limits, expiry, objective, blocked and allowed categories, approval threshold, ask for new merchants, micro-payments. Blocked categories start with the suggested list. Replacing is offered for live mandates, keeps the same agent, fills the form from the old one and keeps fields the form does not show. The micro-payments switch is locked on unless allowed categories are set, because a mandate without that list allows micro-payments whatever the switch says **(call)**.
- **Passkeys:** list and remove. Register is reached from the sign-in screen.

A principal sees their own mandates and the purchases under them; the credit line is the organization's. Amounts are typed and shown in dollars and converted without floating point. Text written by the agent is shown as plain text, with control and direction-changing characters replaced.

## Limits

- The console's server supplies the code that shows the purchase. A compromised one could show one thing and ask you to sign another; a passkey prompt does not display content.
- Anyone who can write to the database, or run the code command, can register a passkey. In the local trial an agent with a shell on the same machine can do both, as it already can reach the database.
- The command-line approval and Ed25519 mandates keep working, so the principal's key file, where one exists, is still a way to sign.

## Testing

- A software authenticator in tests builds real assertions. Each check above has a test that breaks it; also a removed passkey, another principal's passkey or mandate, a reused sign-in challenge, a sign-in assertion offered as an approval, and a used or expired code.
- A passkey-signed mandate authorizes a card purchase and a micro-payment, against real PostgreSQL.
- One browser test with Chromium's virtual authenticator: register, sign in, create a mandate, approve a purchase, revoke.

## Left to the builder

Layout and styling, route names other than the one above, component structure.
