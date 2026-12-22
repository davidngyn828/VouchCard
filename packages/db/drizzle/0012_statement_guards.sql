GRANT SELECT, INSERT ON statements, statement_lines, bank_payments TO vouch_app;
--> statement-breakpoint
CREATE TRIGGER statement_stamp BEFORE INSERT ON statements
  FOR EACH ROW EXECUTE FUNCTION ledger_stamp_txid();
--> statement-breakpoint
-- A statement does not change once issued: its lines are written with it or never.
CREATE FUNCTION statement_line_with_statement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM statements s JOIN ledger_transactions l ON l.org_id = s.org_id
    WHERE s.id = NEW.statement_id AND s.db_txid = pg_current_xact_id() AND s.org_id = NEW.org_id AND l.id = NEW.ledger_tx_id
  ) THEN
    RAISE EXCEPTION 'statement_line_outside: a line belongs to the statement being issued and its organization';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER statement_line_parent BEFORE INSERT ON statement_lines
  FOR EACH ROW EXECUTE FUNCTION statement_line_with_statement();
