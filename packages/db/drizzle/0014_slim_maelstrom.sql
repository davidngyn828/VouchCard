CREATE INDEX "ledger_entries_tx" ON "ledger_entries" USING btree ("ledger_tx_id");--> statement-breakpoint
CREATE INDEX "ledger_tx_org_spend" ON "ledger_transactions" USING btree ("org_id","spend_at");--> statement-breakpoint
CREATE INDEX "statement_lines_credits" ON "statement_lines" USING btree ("statement_id") WHERE "statement_lines"."amount_micros" < 0;