CREATE TABLE "card_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"fingerprint" text NOT NULL,
	"org_id" uuid,
	"authorization_id" text,
	"amount_micros" bigint,
	"outcome" text,
	"flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"ledger_tx_id" uuid,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_events_provider_event_id_unique" UNIQUE("provider","event_id"),
	CONSTRAINT "card_event_type" CHECK ("card_events"."type" in ('capture','reversal','refund')),
	CONSTRAINT "card_event_outcome" CHECK ("card_events"."outcome" in ('POSTED','NOOP','UNMATCHED'))
);
--> statement-breakpoint
ALTER TABLE "credit_balances" DROP CONSTRAINT "balances_non_negative";--> statement-breakpoint
ALTER TABLE "card_events" ADD CONSTRAINT "card_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_balances" ADD CONSTRAINT "balances_non_negative" CHECK ("credit_balances"."limit_micros" >= 0 and "credit_balances"."held_micros" >= 0);