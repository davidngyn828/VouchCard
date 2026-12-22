# VouchCard Phase 5b: the console, watching

## Intent

When a charge looks wrong, the owner of a credit line can see what happened, who allowed it and on what grounds, and hand that evidence to someone else. 5a added acting; this adds looking. It changes nothing about who may spend.

## Goals

- **Activity:** purchase requests, card charges, captures, reversals, refunds and micro-payments, newest first, updating by itself, each with its outcome and why if refused. Purchase requests and card authorizations also show how long the decision took.
- **Ledger:** a chart of available, held and owed credit over time, and every ledger transaction with both sides of each entry.
- **Evidence:** one page per purchase request, from the mandate to what the merchant finally charged, saying whether each signature still checks out, downloadable as one file.
- The agent says why it is buying, and that is kept with the request.
- Card authorization gets no slower.

## Non-goals

Filing or tracking disputes. Judging whether the merchant or the agent was at fault. Evidence pages for micro-payments. Alerts. Staff views across organizations. Exporting the ledger or activity. Keeping the agent's full reasoning or logs. Chaos testing (5c).

## Approaches (how the live view gets its updates)

| Option | Trade-off |
|---|---|
| **Gateway reads the database and pushes over server-sent events (chosen, builder's call)** | No spending service changes for it. Up to about a second behind, and costs a query per open page per second |
| Database notifications from triggers | Immediate, but triggers on the tables the money moves through |
| Services publish to Redis | Immediate, but every service gains a step that can fail on its own |
| The page asks every few seconds | Simplest; your spec asks for server-sent events |

## The agent's reason

- A purchase request gains a required `reason`: 1 to 500 characters, refused if it looks like a card number, like the other free text. All free text, this included, also refuses anything shaped like a card token. The MCP tool `request_payment_clearance` asks for it.
- It is part of the stored request, so it is covered by the request hash that an approval signs.
- **A retry that only rewords the reason is the same request** (call): it gets the first answer, and the first reason is kept. Agents reword.
- **The verifier never sees it** (call): it is the agent arguing for its own purchase, and could talk a model into a yes.
- It is shown on the approval screen and the evidence page as "The agent says", never as fact.
- Requests stored before this have none, and say so.

## Timings

- New table `decision_timings`: kind (`CLEARANCE` or `AUTHORIZATION`), the clearance id or issuer transaction id, organization, outcome (`ANSWERED` or `TIMED_OUT`), milliseconds, time. One row per kind and id: a redelivery adds none.
- The gatekeeper and the card webhook measure from receiving the request to answering it, and write the row after the answer, without waiting for it. A failed write is logged and changes nothing.
- These writes use their own pool of one or two connections and are dropped when it is busy, so they can never hold a connection a card decision needs. No foreign keys to card or request rows.
- A card request that timed out may have left no other row; activity shows it from here. A card matching no card of ours gets no timing.
- A clearance's time includes the verifier, not the wait for a person.
- The activity page shows each time, and the middle and 99th-percentile card authorization time over the last 24 hours for the principal's own cards (call).
- Captures, reversals, refunds and micro-payments are not timed (call).

## Who sees what

A principal sees activity and evidence for their own mandates only; anyone else's is "not found". The credit line is shared, so the chart and the ledger transactions cover the whole organization, but a transaction links to evidence only when it is the principal's own. "Own" means the mandate, organization and agent all match, as on the approvals list; a request naming no real mandate of theirs is shown to nobody. Card events that match no card of the organization are not shown.

**A card event belongs to a purchase through its card only** (each request has its own single-use card). The authorization id an event names can point at another card, and is never used for this.

## Activity

Read from the clearances, card transactions, refused charges, card events and payments already stored, merged by time. Settlement's own zero-amount rows that close an authorization are not charges and are left out. The page shows the latest 100 and updates in place; nothing already on screen is reordered by a status change. The stream ends when the session does. If the stream drops, the page says it is not live and reconnects.

The watching must not burden the database the card path uses: indexes for reading by organization and time, a cheap check for anything new before reading it, a time limit on the gateway's queries, and no repeated reloading of the chart.

## Ledger

Transactions newest first, 50 at a time, including refused ones (which have no entries), each with type, time, amount, reasons, flags and its debits and credits. The chart covers 30 or 90 days and is built from the entries, so its last point equals the current balances. It is drawn as SVG with no chart library, and its values are also available as a table.

## Evidence

One page per purchase request, reached from an activity item or a ledger transaction:

1. The mandate as signed, who signed it, and whether the signature verifies now.
2. The request: merchant, URL, cart, totals, the agent's reason and trace id.
3. The decision: rule reasons, verifier verdict, and where approval stands: not needed, denied by the rules, waiting, expired unanswered, approved or rejected. An approval or rejection shows whether its signature verifies, against the stored request and maximum. Without one, the page says the request is not signed by a person: the agent's own request signature is not kept. If a check after approval failed, the reasons approval was first needed are no longer known, and the page says so.
4. What followed: authorizations and refusals, captures, reversals, refunds, and the ledger transactions.

The mandate's id, agent and principal are also checked against the signed document. A removed passkey still verifies what it signed, and is marked removed. A check that fails says so plainly and hides nothing.

**Download:** one JSON file with the same content, plus the exact signed bytes, signatures, public keys and, for passkeys, the site they were made for, so another party can check the signatures without VouchCard. The page also prints cleanly for a person who will not read JSON.

**Never included,** on the page or in the file: card tokens, raw issuer payloads (which carry them), payment headers, session or registration data. The gateway's database user can read these, so reads name their columns and never take whole rows.

## Limits

- The signature checks show that a key signed those exact values. A passkey prompt does not display them, so it cannot show that the person read the cart.
- Which key belongs to whom, the verdict and the card activity are this system's own records. Someone who can write to the database could change them.
- The agent's reason and trace id are whatever the agent sent.

## Parts

- `apps/api-gateway`: the activity, stream, ledger and evidence reads.
- `apps/web-console`: the Activity, Ledger and Evidence pages.
- `apps/intent-gatekeeper`, `apps/jit-auth-engine`: timings; the gatekeeper also takes `reason`.
- `apps/mcp-server`: the `reason` input.
- `packages/db`: `decision_timings`, inserted and read by the services' user.

## Testing

- Every read refuses another principal's and another organization's data.
- No card token or payment header appears in any response or file, checked against a world that has all of them.
- A tampered mandate, request or signature shows as failing.
- The chart's last point equals the balances after holds, captures, refunds and repayments.
- A card authorization answers the same when timing writes fail, or when many hang at once.
- A capture naming another card's authorization appears only on its own card's evidence.
- A browser test: activity updates without a reload, through the console's forwarding (which must not buffer or drop an idle stream), and an evidence page opens and downloads.

## Left to the builder

Layout, styling, route names, how the stream notices changes, its heartbeat and shutdown.
