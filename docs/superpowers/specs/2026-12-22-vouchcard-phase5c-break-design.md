# VouchCard Phase 5c: chaos testing

## Intent

Show that no crash, lost message or unavailable store leaves money wrong or a purchase stuck, and fix what does. The last part of Phase 5 (5a: acting, 5b: watching).

The original specification only names this "Chaos Testing". The meaning above was proposed and accepted.

## Goals

- Every flow that moves money or grants spending is stopped at every point between two durable writes, and ends correct.
- Lost, repeated, late and out-of-order messages end correct.
- An unavailable database or Redis never approves a charge and never corrupts the books.
- Failures found are fixed.
- A short table tells an operator what each failure does and how long until it clears.

## Non-goals

- Importing an issuer's daily settlement file. A capture that never reaches us is a documented gap.
- Load, latency or soak testing.
- Faults in PostgreSQL, Redis or Temporal themselves (lost committed data, disk full, failover).
- Production alerting or monitoring.
- Losing a chain or issuer that lies about what happened.

## Anti-goals

- Tests that pass because the "crash" still let error handlers write. A stopped process writes nothing more.
- Hooks or flags in production code that exist to make it fail.
- Flaky tests: every failure must be reproducible from its name.
- Hand-listed crash points that silently miss a write added later.

## Constraints

- Real PostgreSQL and Redis, no database mocks. No Docker commands. No test calls the Anthropic API.
- The existing safety rules hold: ledger append-only, limit = available + holds + receivables, money as bigint micro-dollars, card tokens never logged.
- The card webhook stays within its latency budget and gains no new work.

## Approaches

| Approach | Trade-off |
|---|---|
| **A. In-process tests that stop a service after its Nth write (chosen), plus a few real process kills** | Deterministic and complete over the writes of a flow. A "stop" is simulated, so a few real kills check that the simulation is honest. |
| B. Real processes killed at random under traffic | Closest to production, but hard to reproduce and likely to miss the narrow gap between two writes. |
| C. A network fault proxy between containers | Good for slow and cut connections, but needs Docker, which is ruled out here, and still cannot aim at a point between two writes. |

## What is broken today

Found by reading the code; each gets a failing test before its fix.

1. **A clearance interrupted while `PROCESSING` stays so forever**, both on first submission and after a person approves it. Retries answer "still being processed". Nothing cleans it up.
2. **A card event saved but not posted stays unposted** unless the issuer sends it again. What is owed is understated.
3. **A bank repayment claimed but not posted stays unposted** unless the bank sends it again. What is owed is overstated.

4. **An agent can be told "may be charged" forever about a micro-payment.** Once the MCP server holds a signature it never asks the payment service again, so it keeps that answer even after the money has been given back.

Already handled in the database, and to be proved by the tests: interrupted card authorizations, orphaned and expired holds, unfinished micro-payments, missed statements.

## Fixes

The first three join the existing 15-minute sweep job. Each acts only on rows old enough that no live request can still own them, is safe to run twice or beside a redelivery, and counts and logs a failure without blocking the other rows.

1. **Interrupted clearance.** A `PROCESSING` clearance is moved to `DENIED` with reason `INTERRUPTED`, and any card it got is closed so no charge can use it. "Old enough" is 5 minutes after creation, or, when a person had approved it, 5 minutes after the approval window ended. The live request must be unable to overwrite this: its own final status writes apply only to a row still `PROCESSING`, and if they lose, it reports what the row says, closing its card only when the row is not `APPROVED` (an approval can be saved and its acknowledgement lost, and that card must keep working). The agent retries with a new idempotency key. The console shows it as interrupted, in plain words.
2. **Unposted card events.** Events with no outcome after 5 minutes are posted from their stored payload, oldest first, through the same code a redelivery uses.
3. **Unposted repayments.** Claimed repayments with no ledger posting after 5 minutes are posted with the same key and reference a redelivery would use.
4. **A settled answer for micro-payments** (in the MCP server, not the sweep). Before repeating "may be charged", including an answer it had kept, it asks the payment service about that purchase again. Given back: the agent is told nothing was charged. Billed: it is told it was charged. Still undecided: "may be charged" stands.

Anything else the tests find is fixed the same way, unless it needs a product decision, which comes back to the owner.

## The tests

**Flows:** clearance (approved outright, held for a person, approved, rejected); card authorization; capture (full and partial), reversal and refund; micro-payment from request to billing; enclave checkout (card form and token); bank repayment; monthly statement.

**Faults:**

- **Stop:** for each flow, count the durable writes (database commits, unlock store changes, the checkout's sent marker), then run it once per write with the service dying just after it. From then on every call that process makes fails, including its error handling. Ledger operations are single database transactions, so a stop inside one rolls it back.
- **Lost:** a request or response never arrives, in both directions, including a lost answer to a committed action.
- **Repeated and reordered:** the same message twice at once; capture or reversal before authorization; redelivery after the sweep.
- **Unavailable:** database down, Redis down, Redis emptied, the job worker not running for a while.

**After each case** the callers retry as the real ones do, then the background jobs run with the clock moved past their margins. Then all of these must hold:

- For each credit line, limit = available + holds + receivables, and the stored balances equal the sum of the ledger entries.
- Every purchase, payment, event and repayment is posted at most once, and everything known to have happened is posted.
- No hold is open that nothing will ever close; no clearance, authorization or payment is left unfinished.
- What the agent, issuer or bank was last told agrees with the books. An answer of "unknown" or "may be charged" is acceptable only until the cleanup has run.
- No card was approved without a recorded unlock, and no clearance produced more than one charge.

**Real kills:** a few cases, including at least one per long-running service that moves money, start the service as a real process, kill it at a chosen step and restart it. Production code gets no hooks for this.

## Deliverables

- A test-only workspace package, run by the normal test command, adding no more than about five minutes to it.
- The four fixes, and any others found.
- `docs/failure-behavior.md`: one row per failure with what the caller sees, what the books show meanwhile, what clears it up, how long that takes, and the test that proves it. Known gaps are listed there: a capture that never reaches us (the hold is released after 7 days and nothing is billed), and whatever else the tests show cannot be fixed here.

## Left to the builder

How a stop is injected, how a real process is made to pause at a chosen step, the package's name, how cases are grouped, and the wording shown for `INTERRUPTED`.
