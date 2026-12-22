CREATE TABLE "decision_timings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref" text NOT NULL,
	"clearance_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decision_timings_kind_ref_unique" UNIQUE("kind","ref"),
	CONSTRAINT "timing_kind" CHECK ("decision_timings"."kind" in ('CLEARANCE','AUTHORIZATION')),
	CONSTRAINT "timing_outcome" CHECK ("decision_timings"."outcome" in ('ANSWERED','TIMED_OUT'))
);
--> statement-breakpoint
CREATE INDEX "timings_org_time" ON "decision_timings" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "timings_clearance" ON "decision_timings" USING btree ("clearance_id");--> statement-breakpoint
CREATE INDEX "refusals_org_time" ON "authorization_refusals" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "card_events_org_time" ON "card_events" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "card_tx_org_time" ON "card_transactions" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "card_tx_clearance" ON "card_transactions" USING btree ("clearance_id");--> statement-breakpoint
CREATE INDEX "clearances_org_time" ON "intent_clearances" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "ledger_tx_org_time" ON "ledger_transactions" USING btree ("org_id","created_at","id");--> statement-breakpoint
CREATE INDEX "payments_org_time" ON "payments" USING btree ("org_id","created_at");