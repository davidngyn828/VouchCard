CREATE TABLE "card_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"card_id" uuid NOT NULL,
	"clearance_id" uuid NOT NULL,
	"issuer_provider" text NOT NULL,
	"issuer_tx_id" text NOT NULL,
	"state" text NOT NULL,
	"fingerprint" text NOT NULL,
	"mcc" text NOT NULL,
	"merchant_descriptor" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"reasons" text[] DEFAULT '{}'::text[] NOT NULL,
	"hold_id" uuid,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_transactions_issuer_provider_issuer_tx_id_unique" UNIQUE("issuer_provider","issuer_tx_id"),
	CONSTRAINT "card_tx_state" CHECK ("card_transactions"."state" in ('PENDING','AUTHORIZED','DECLINED'))
);
--> statement-breakpoint
CREATE TABLE "intent_clearances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"mandate_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"request" jsonb NOT NULL,
	"merchant_name_normalized" text NOT NULL,
	"requested_micros" bigint NOT NULL,
	"max_micros" bigint NOT NULL,
	"mcc" text NOT NULL,
	"currency" text NOT NULL,
	"first_time_merchant" boolean NOT NULL,
	"verdict" jsonb,
	"reasons" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text NOT NULL,
	"decision_signature" text,
	"trace_id" text NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "intent_clearances_org_id_agent_id_idempotency_key_unique" UNIQUE("org_id","agent_id","idempotency_key"),
	CONSTRAINT "clearance_status" CHECK ("intent_clearances"."status" in ('PROCESSING','DENIED','PENDING_APPROVAL','APPROVED','REJECTED','EXPIRED')),
	CONSTRAINT "clearance_currency" CHECK ("intent_clearances"."currency" = 'USD')
);
--> statement-breakpoint
CREATE TABLE "virtual_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"clearance_id" uuid NOT NULL,
	"mandate_id" uuid NOT NULL,
	"issuer_provider" text NOT NULL,
	"token" text NOT NULL,
	"card_type" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "virtual_cards_clearance_id_unique" UNIQUE("clearance_id"),
	CONSTRAINT "virtual_cards_token_unique" UNIQUE("token")
);
--> statement-breakpoint
ALTER TABLE "agent_identities" ADD COLUMN "public_key" text;--> statement-breakpoint
ALTER TABLE "holds" ADD COLUMN "clearance_id" uuid;--> statement-breakpoint
ALTER TABLE "card_transactions" ADD CONSTRAINT "card_transactions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_transactions" ADD CONSTRAINT "card_transactions_card_id_virtual_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."virtual_cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_transactions" ADD CONSTRAINT "card_transactions_clearance_id_intent_clearances_id_fk" FOREIGN KEY ("clearance_id") REFERENCES "public"."intent_clearances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intent_clearances" ADD CONSTRAINT "intent_clearances_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intent_clearances" ADD CONSTRAINT "intent_clearances_agent_id_agent_identities_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent_identities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "virtual_cards" ADD CONSTRAINT "virtual_cards_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "virtual_cards" ADD CONSTRAINT "virtual_cards_clearance_id_intent_clearances_id_fk" FOREIGN KEY ("clearance_id") REFERENCES "public"."intent_clearances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "virtual_cards" ADD CONSTRAINT "virtual_cards_mandate_id_mandates_id_fk" FOREIGN KEY ("mandate_id") REFERENCES "public"."mandates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "clearances_merchant" ON "intent_clearances" USING btree ("org_id","merchant_name_normalized");--> statement-breakpoint
CREATE INDEX "holds_mandate_created" ON "holds" USING btree ("mandate_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "holds_clearance" ON "holds" USING btree ("clearance_id") WHERE "holds"."clearance_id" is not null;--> statement-breakpoint
CREATE INDEX "ledger_tx_mandate_spend" ON "ledger_transactions" USING btree ("mandate_id","spend_at");