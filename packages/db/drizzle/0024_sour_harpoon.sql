ALTER TABLE "bank_payments" ADD COLUMN "posted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "bank_payments_unposted" ON "bank_payments" USING btree ("created_at") WHERE "bank_payments"."posted_at" is null;--> statement-breakpoint
-- The app may record that a repayment was posted, and change nothing else about it.
GRANT UPDATE (posted_at) ON bank_payments TO vouch_app;--> statement-breakpoint
UPDATE bank_payments b SET posted_at = l.created_at FROM ledger_transactions l
  WHERE l.org_id = b.org_id AND l.idempotency_key = 'bank:' || b.payment_ref;
