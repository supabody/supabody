ALTER TABLE "planned_workouts" ADD COLUMN "source" text DEFAULT 'assistant' NOT NULL;--> statement-breakpoint
ALTER TABLE "planned_workouts" ADD COLUMN "user_modified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "planned_workouts" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workout_templates" ADD COLUMN "strength" jsonb;