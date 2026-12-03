CREATE TABLE "training_availability" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"days" jsonb NOT NULL,
	"long_session_day" text,
	"weekly_hours" real,
	"notes" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workout_details" ADD COLUMN "perceived_effort" smallint;--> statement-breakpoint
ALTER TABLE "workout_details" ADD COLUMN "shape" text;--> statement-breakpoint
ALTER TABLE "workout_details" ADD COLUMN "work_intervals" jsonb;--> statement-breakpoint
ALTER TABLE "workout_details" ADD COLUMN "feel" smallint;--> statement-breakpoint
ALTER TABLE "workout_curves" ADD COLUMN "hr_bpm" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "training_plans" ADD COLUMN "weekly_targets" jsonb;--> statement-breakpoint
ALTER TABLE "training_availability" ADD CONSTRAINT "training_availability_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;