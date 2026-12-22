-- The app role may change only the columns that are meant to move.
REVOKE UPDATE ON credit_balances, holds, mandates, agent_identities FROM vouch_app;
--> statement-breakpoint
GRANT UPDATE (limit_micros, available_micros, held_micros, receivable_micros) ON credit_balances TO vouch_app;
--> statement-breakpoint
GRANT UPDATE (captured_micros, released_micros, over_captured_micros, status) ON holds TO vouch_app;
--> statement-breakpoint
GRANT UPDATE (revoked_at) ON mandates TO vouch_app;
--> statement-breakpoint
GRANT UPDATE (status) ON agent_identities TO vouch_app;
--> statement-breakpoint
CREATE FUNCTION ledger_entry_same_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT org_id FROM ledger_transactions WHERE id = NEW.ledger_tx_id)
     IS DISTINCT FROM (SELECT org_id FROM ledger_accounts WHERE id = NEW.account_id) THEN
    RAISE EXCEPTION 'entry account belongs to another organization';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER ledger_entry_org BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entry_same_org();
