-- The enclave proxy's own role: it reads what a checkout needs and can write nothing.
-- No credential here: the role cannot sign in until each environment sets one with ALTER ROLE.
DO $$ BEGIN
  CREATE ROLE vouch_proxy LOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO vouch_proxy;
--> statement-breakpoint
GRANT SELECT ON intent_clearances, virtual_cards, card_transactions, authorization_refusals, agent_identities,
  principal_keys, holds, card_events TO vouch_proxy;
