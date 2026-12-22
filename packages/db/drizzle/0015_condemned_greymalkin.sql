CREATE TABLE "authorization_refusals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"card_id" uuid NOT NULL,
	"clearance_id" uuid NOT NULL,
	"issuer_provider" text NOT NULL,
	"issuer_tx_id" text NOT NULL,
	"reasons" text[] NOT NULL,
	"amount_micros" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "authorization_refusals_issuer_provider_issuer_tx_id_unique" UNIQUE("issuer_provider","issuer_tx_id")
);
--> statement-breakpoint
ALTER TABLE "authorization_refusals" ADD CONSTRAINT "authorization_refusals_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "authorization_refusals" ADD CONSTRAINT "authorization_refusals_card_id_virtual_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."virtual_cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "authorization_refusals" ADD CONSTRAINT "authorization_refusals_clearance_id_intent_clearances_id_fk" FOREIGN KEY ("clearance_id") REFERENCES "public"."intent_clearances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "authorization_refusals_clearance_id_index" ON "authorization_refusals" USING btree ("clearance_id");