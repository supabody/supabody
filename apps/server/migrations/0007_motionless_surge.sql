CREATE TABLE "meal_import_meals" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"import_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meal_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"app" text NOT NULL,
	"meals" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "meal_import_meals" ADD CONSTRAINT "meal_import_meals_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meal_import_meals" ADD CONSTRAINT "meal_import_meals_import_id_meal_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."meal_imports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meal_imports" ADD CONSTRAINT "meal_imports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meal_import_meals_import_idx" ON "meal_import_meals" USING btree ("import_id");--> statement-breakpoint
CREATE INDEX "meal_imports_user_idx" ON "meal_imports" USING btree ("user_id","created_at");