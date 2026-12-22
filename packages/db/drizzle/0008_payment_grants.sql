GRANT SELECT, INSERT ON payments, simulated_chain_uses TO vouch_app;
--> statement-breakpoint
GRANT UPDATE (hold_id, state, reasons, header) ON payments TO vouch_app;
