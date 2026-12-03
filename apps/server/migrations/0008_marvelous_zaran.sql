ALTER TABLE "profiles" ADD COLUMN "widgets_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "widgets_expanded" boolean DEFAULT false NOT NULL;