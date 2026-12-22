# What VouchCard does when something fails

For whoever runs it. "The sweep" is the job that runs every 15 minutes and acts on anything left unfinished for 5 minutes, so it clears things up within about 20 minutes. "The payments job" runs every minute. Both need the Temporal worker; while it is down nothing is lost, only delayed. A worker that dies mid-job is noticed after 30 seconds without a heartbeat, and the job runs again on the next worker.

Tests are in `packages/chaos/test` unless a path is given.

## A service stops partway

| Stops while | The caller sees | The books meanwhile | What clears it up | How long | Proved by |
|---|---|---|---|---|---|
| Gatekeeper, clearing a request | No answer, then "still being processed" | Nothing held | The sweep denies it as `INTERRUPTED` and closes any card; the agent asks again with a new key | About 20 min | `stop-purchase`: a clearance approved outright, held for a person; `kill`: the gatekeeper |
| Gatekeeper, after a person approves | An error, then "already decided" | Nothing held | As above, counted from the end of the 10-minute approval window. The person must approve a new request | Up to about 30 min | `stop-purchase`: a person's approval |
| Gatekeeper, after a person rejects | An error | Nothing held | Nothing to do: the rejection stands once saved | At once | `stop-purchase`: a person's rejection |
| Card webhook, authorizing | No answer | The amount may be held | If the approval was already saved, the issuer's retry gets it again; otherwise the retry is declined. A reversal releases the hold. With neither, the sweep releases a hold whose approval was not saved; a saved approval stays held until it expires | At the retry or reversal; else about 20 min, or 7 days for a saved approval | `stop-purchase`: a card authorization (both), an approval the issuer never follows up; `kill`: the card webhook |
| Settlement, posting a capture, reversal or refund | No answer | The event is saved but not posted | The issuer's redelivery, or the sweep from the saved event | At redelivery, else about 20 min | `stop-money`; `kill`: settlement |
| Billing, posting a repayment | No answer | The repayment is claimed but not posted | The bank's redelivery, or the sweep | At redelivery, else about 20 min | `stop-money`: a bank repayment; `kill`: billing |
| Payment service, making a payment | No answer, then "still being processed" | The amount may be held | The payments job gives it up and releases the hold | About 6 min | `stop-money`: the payment service stopped; `kill`: the payment service |
| Payments job, settling a payment | Nothing | Unchanged until it runs again | Its next run. If the whole worker died, Temporal notices the silence and runs the job again | About 1 min | `stop-money`: the job stopped; `kill`: the Temporal worker |
| Sweep, partway | Nothing | Partly cleaned up | A retry if the worker died, else its next run | About 30 s, else 15 min | `stop-money`: halfway through cleaning up |
| Statement job | Nothing | Unchanged | Its retries, then the next day's run | Up to a day | `stop-money`: issuing a statement |
| Enclave proxy, during a checkout | No answer, then `unknown` | Held only if the shop charged | Calling again: once the clearance has run out the answer is `paid` or `declined` | About 6 min | `stop-checkout`; `kill`: the enclave proxy, both before and after the shop charged |

## A message is lost, repeated or out of order

| Failure | The caller sees | The books | What clears it up | How long | Proved by |
|---|---|---|---|---|---|
| An answer is lost and the sender sends again | The same answer; a second approval is told "already decided" | Posted once | The sender's own retry | At the retry | `messages`: an answer that is lost |
| An approval is saved and the database's acknowledgement lost | An error | Approved, and its card works | Nothing to do: reading the request shows it approved | At once | `apps/intent-gatekeeper/test/late.test.ts` |
| A request finishes after the sweep gave up on it | Denied, `INTERRUPTED`, no card | Nothing held; no card is made, or the one made is closed and its unlock removed | Nothing to do | At once | `apps/intent-gatekeeper/test/late.test.ts` |
| The same message arrives twice at once | One answer; the other may be told to wait or try again | Posted once | A retry by whoever was told to | At the retry | `messages`: the same message twice at once |
| A capture or reversal arrives before its authorization | The authorization is declined | A capture is still owed; a reversal leaves nothing | Nothing to do | At once | `messages`: messages out of order |
| The issuer never hears an authorization answer | The shop is declined, `ISSUER_UNAVAILABLE` | Nothing held | The issuer's reversal | When it arrives | `messages`: an issuer that never hears |
| The agent was told a micro-payment "may be charged" | Asked again: nothing charged, charged, or the earlier answer while still unsure | Whatever the payments job decided | The agent asking again | Once the payments job has decided | `apps/mcp-server/test/settled.test.ts` |

## A store or the jobs are away

| Failure | The caller sees | The books | What clears it up | How long | Proved by |
|---|---|---|---|---|---|
| PostgreSQL down | Errors, and a declined card | Unchanged; nothing is approved or posted | Senders sending again | When it is back | `stores`: the database away |
| Redis down | Clearances denied `UNLOCK_UNAVAILABLE`, cards declined | Captures and repayments still post | New requests | When it is back | `stores`: Redis away |
| The unlock for an approved purchase is lost | The card is declined, `NO_UNLOCK` | Nothing held or owed | The agent asks again | At the next request | `stores`: an unlock lost |
| Jobs not run for days | Nothing | Left unfinished until they run; money already received is posted before any hold is expired | The next run. One run posts at most 500 saved events and 500 repayments, and expires no hold while events are still waiting | One run, or several after a large backlog | `stores`: jobs not run for eight days; `temporal/workflows/test/replay-events.test.ts` |

## Known gaps

- **A capture that never reaches us.** If the issuer stops sending before we save the event, the hold is released after 7 days and nothing is billed. Recovering it needs the issuer's daily settlement file, which is not imported.
- **A restarted MCP server forgets its purchases.** Reusing a purchase ID still cannot pay twice, but if the seller now asks for different terms the agent is told its earlier result is gone, without saying whether it was charged.
- **A row that can never be posted** is counted and logged by every sweep run. Nothing alerts anyone.
- **Not tested:** PostgreSQL, Redis or Temporal losing data they had confirmed, a full disk, failover, slow or half-open network connections.
