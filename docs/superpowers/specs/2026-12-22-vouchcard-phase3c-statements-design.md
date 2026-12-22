# VouchCard Phase 3, part 3: statements

Status: approved 2026-12-22.

Items marked **(call)** were filled in while writing and were not discussed. Check those.

## Intent

Agents spend on credit, and nothing yet tells the customer what they owe or by when. Once a month each organization gets one bill that rolls up card charges and many tiny x402 payments, with an amount due and a due date, shown as paid or overdue as repayments come in.

## Goals

- A scheduled job issues one statement per organization per completed calendar month (UTC).
- Each statement reconciles to the micro-dollar with the ledger.
- The customer's principal can read statements.
- Repayments can arrive from outside, from a simulated bank.

## Non-goals

Automatic collection (auto-repay), a real bank, interest, fees and late charges, PDFs, email or other notices, a screen, disputes, other currencies, consequences for overdue bills (see below).

## Anti-goals

- A movement of money on two statements, or on none.
- A statement that changes after it is issued.
- An amount due that cannot be paid exactly.

## Approaches

| Option | Trade-off |
|---|---|
| A. Work the statement out when asked | No new storage, but a late-recorded charge can change a month already shown to the customer. |
| **B. A job issues and stores statements (chosen)** | A bill is fixed once issued. Needs new tables and a schedule. |
| C. Keep a running bill, updated by every ledger write | Always current, but adds work to the card authorization path. |

## What goes on a statement

Every ledger transaction that changes what is owed: captures (card and x402), force-posts, micro debits, refunds and repayments. Reservations are not owed and do not appear.

A statement takes every such transaction dated before the month's end (by the ledger's recorded transaction time) that is on no earlier statement. So one recorded late goes on the next bill, and none is lost or billed twice. The first statement covers everything before its month's end.

Opening balance is the previous closing balance. Closing = opening + lines.

Each line keeps its date, kind, amount and a description fixed at issue: the merchant for card charges and refunds, the paid address for x402, otherwise the external reference **(call)**.

## Amount due, paid, overdue

- **Amount due** is the closing balance rounded down to whole cents, or zero if the balance is zero or in the customer's favour. Banks move cents; x402 amounts are fractions of a cent. The remainder stays in the balance and carries forward **(call)**.
- **Due date** is the 15th of the following month, or 14 days after issue if that is later, to the end of that day UTC **(call)**. A statement issued late, after an outage or over older history, is never overdue on arrival. The date is fixed at issue.
- **Paid** when repayments and refunds recorded after the statement's lines reach its amount due **(call: refunds count)**. An unpaid amount also appears in the next statement's opening balance; the same repayment settles both.
- **Overdue** when not paid by the due date. Paid later, it shows as paid, with the time it was paid.
- Status is worked out from the ledger when read, not stored, so it cannot disagree with the books.
- Added after the build: reading uses later statements' lines and what is not billed yet, and does not search older history. A repayment that a clock dates more than a day before the last billed month's end counts once the next statement is issued **(call)**.

**Overdue does nothing else** **(call)**. The credit limit still bounds what can be owed.

## Repayments

A signed webhook from a simulated bank, like the card issuer's: organization, amount in cents, payment reference. The same reference never posts twice, even under another organization **(call)**.

A repayment larger than what is owed is recorded and leaves a credit balance **(call)**. Phase 1 rejects this; money that has already arrived should not be refused.

## Reading

Signed requests from a principal of the organization, as for the gatekeeper; agents are refused **(call)**. A list of statements, and one statement with its totals by kind, x402 totals by seller, and its lines in pages. Money is decimal strings of micro-dollars.

## Job

A Temporal schedule runs daily **(call)** and issues every missing statement for completed months, oldest first, so a missed run is caught up. Running it twice, or twice at once, issues nothing extra. A month with no lines and a zero balance gets no statement **(call)**.

Added after the build: if any organization's bill fails, the run is retried five times over about an hour and a half and then shows as failed in Temporal, naming the organizations **(call)**. Nothing sends an alert.

## Data

New migrations only: statements and statement lines. A ledger transaction can be on only one line. The application role can add and read them, never change or remove them.

## Service

A new `apps/billing-service` for reading and the bank webhook, port 4005 **(call)**. The job lives in `temporal/workflows`.

## Tests

Real PostgreSQL. Totals reconcile with ledger balances; a late-recorded transaction lands on the next statement; concurrent and repeated runs; missed months caught up; rounding and carry; credit balance; paid, partly paid, overdue and paid late; repeated repayment reference; another organization's statement cannot be read; the app role cannot alter a statement.

## Constraints

No commits, pushes or branch changes by the implementer. Money is integer micro-dollars.

## Left to the builder

File layout, table and route shapes, page size, error bodies.
