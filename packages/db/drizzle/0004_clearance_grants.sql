GRANT SELECT, INSERT ON intent_clearances, virtual_cards, card_transactions TO vouch_app;
--> statement-breakpoint
GRANT UPDATE (status, reasons, verdict, first_time_merchant, decision_signature, expires_at) ON intent_clearances TO vouch_app;
--> statement-breakpoint
GRANT UPDATE (status) ON virtual_cards TO vouch_app;
--> statement-breakpoint
GRANT UPDATE (state, reasons, hold_id) ON card_transactions TO vouch_app;
