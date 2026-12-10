CREATE TABLE "lifter_maxes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"exercise_id" text NOT NULL,
	"effective_from" date NOT NULL,
	"one_rep_max_kg" double precision NOT NULL,
	"training_max_pct" double precision DEFAULT 90 NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "program_enrollments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"program_id" text NOT NULL,
	"start_date" date NOT NULL,
	"weekdays" smallint[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"stopped_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "weight_step_kg" double precision;--> statement-breakpoint
ALTER TABLE "planned_workouts" ADD COLUMN "program_enrollment_id" uuid;--> statement-breakpoint
ALTER TABLE "planned_workouts" ADD COLUMN "program_session" smallint;--> statement-breakpoint
ALTER TABLE "lifter_maxes" ADD CONSTRAINT "lifter_maxes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "program_enrollments" ADD CONSTRAINT "program_enrollments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "lifter_maxes_user_exercise_date_uq" ON "lifter_maxes" USING btree ("user_id","exercise_id","effective_from");--> statement-breakpoint
CREATE INDEX "program_enrollments_user_idx" ON "program_enrollments" USING btree ("user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "program_enrollments_active_uq" ON "program_enrollments" USING btree ("user_id") WHERE "program_enrollments"."status" = 'active';--> statement-breakpoint
ALTER TABLE "planned_workouts" ADD CONSTRAINT "planned_workouts_program_enrollment_id_program_enrollments_id_fk" FOREIGN KEY ("program_enrollment_id") REFERENCES "public"."program_enrollments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "planned_workouts_program_session_uq" ON "planned_workouts" USING btree ("program_enrollment_id","program_session");