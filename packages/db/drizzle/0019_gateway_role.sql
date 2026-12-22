-- The console's gateway: what the services have, and it alone adds passkeys and registration codes,
-- so no other service can give itself a way to sign for a principal.
-- No credential here: the role cannot sign in until each environment sets one with ALTER ROLE.
DO $$ BEGIN
  CREATE ROLE vouch_gateway LOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
GRANT vouch_app TO vouch_gateway;
--> statement-breakpoint
GRANT SELECT ON passkeys TO vouch_app;
--> statement-breakpoint
GRANT INSERT, UPDATE (removed_at) ON passkeys TO vouch_gateway;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (used_at) ON registration_codes TO vouch_gateway;
