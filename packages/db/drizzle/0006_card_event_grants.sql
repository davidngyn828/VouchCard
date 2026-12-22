GRANT SELECT, INSERT ON card_events TO vouch_app;
--> statement-breakpoint
GRANT UPDATE (outcome, flags, org_id, ledger_tx_id) ON card_events TO vouch_app;
