CREATE TABLE "activity_credit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"percent" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "weight_unit" text;--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "length_unit" text;--> statement-breakpoint
ALTER TABLE "samples" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "activity_credit" ADD CONSTRAINT "activity_credit_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "activity_credit_user_date_uq" ON "activity_credit" USING btree ("user_id","effective_from");