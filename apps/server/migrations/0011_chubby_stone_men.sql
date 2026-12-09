CREATE TABLE "planned_meals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"planned_date" date NOT NULL,
	"planned_time" text,
	"meal_type" text DEFAULT 'other' NOT NULL,
	"name" text NOT NULL,
	"note" text,
	"itemised" boolean DEFAULT true NOT NULL,
	"saved_meal_id" uuid,
	"items" jsonb NOT NULL,
	"status" text DEFAULT 'planned' NOT NULL,
	"logged_event_id" uuid,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "planned_meals" ADD CONSTRAINT "planned_meals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_meals" ADD CONSTRAINT "planned_meals_saved_meal_id_saved_meals_id_fk" FOREIGN KEY ("saved_meal_id") REFERENCES "public"."saved_meals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_meals" ADD CONSTRAINT "planned_meals_logged_event_id_events_id_fk" FOREIGN KEY ("logged_event_id") REFERENCES "public"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "planned_meals_user_date_idx" ON "planned_meals" USING btree ("user_id","planned_date");--> statement-breakpoint
CREATE UNIQUE INDEX "planned_meals_user_key_idx" ON "planned_meals" USING btree ("user_id","idempotency_key");