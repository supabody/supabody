CREATE TABLE "exercises" (
	"id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"name" text NOT NULL,
	"aliases" text[] NOT NULL,
	"primary_muscles" text[] NOT NULL,
	"secondary_muscles" text[] NOT NULL,
	"muscle_group" text NOT NULL,
	"equipment" text,
	"category" text NOT NULL,
	"level" text,
	"force" text,
	"mechanic" text,
	"tracking_type" text NOT NULL,
	"instructions" text[] NOT NULL,
	"credit" jsonb NOT NULL,
	"media" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "exercises_muscle_group_idx" ON "exercises" USING btree ("muscle_group");