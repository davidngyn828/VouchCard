-- A payment only moves forward, and what was signed for it is fixed once it leaves RECEIVED.
CREATE FUNCTION payment_forward_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
    (OLD.state = 'RECEIVED' AND NEW.state IN ('REFUSED', 'SIGNED', 'FREED'))
    OR (OLD.state = 'SIGNED' AND NEW.state IN ('PAID', 'FREED'))
  ) THEN
    RAISE EXCEPTION 'payment_transition: % cannot become %', OLD.state, NEW.state;
  END IF;
  IF OLD.state <> 'RECEIVED' AND (NEW.header IS DISTINCT FROM OLD.header OR NEW.hold_id IS DISTINCT FROM OLD.hold_id) THEN
    RAISE EXCEPTION 'payment_fixed: header and hold cannot change';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER payment_transitions BEFORE UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION payment_forward_only();
