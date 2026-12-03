CREATE TABLE "menstrual_cycle_details" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"period_length_days" integer,
	"cycle_length_days" integer,
	"predicted_cycle_length_days" integer
);
--> statement-breakpoint
CREATE TABLE "sync_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"trigger" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"outcome" text NOT NULL,
	"records" jsonb NOT NULL,
	"error_kind" text,
	"message" text
);
--> statement-breakpoint
CREATE TABLE "hydration_details" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"volume_ml" real NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meal_details" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"meal_type" text DEFAULT 'other' NOT NULL,
	"note" text,
	"itemised" boolean DEFAULT true NOT NULL,
	"saved_meal_id" uuid
);
--> statement-breakpoint
CREATE TABLE "meal_item_nutrients" (
	"meal_item_id" uuid NOT NULL,
	"nutrient" text NOT NULL,
	"amount" double precision NOT NULL,
	CONSTRAINT "meal_item_nutrients_meal_item_id_nutrient_pk" PRIMARY KEY("meal_item_id","nutrient")
);
--> statement-breakpoint
CREATE TABLE "meal_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"name" text NOT NULL,
	"quantity" double precision,
	"unit" text,
	"food_source" text,
	"food_id" text,
	"barcode" text,
	"energy_kcal" real,
	"protein_g" real,
	"carbs_g" real,
	"fat_g" real,
	"fibre_g" real,
	"sugar_g" real,
	"added_sugar_g" real,
	"saturated_fat_g" real,
	"trans_fat_g" real,
	"sodium_mg" real,
	"caffeine_mg" real,
	"alcohol_g" real
);
--> statement-breakpoint
CREATE TABLE "nutrition_goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"energy_kcal" real,
	"protein_g" real,
	"carbs_g" real,
	"fat_g" real,
	"fibre_g" real,
	"water_ml" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "off_products" (
	"code" text PRIMARY KEY NOT NULL,
	"name" text,
	"brand" text,
	"serving_size" text,
	"serving_quantity" real,
	"basis_unit" text DEFAULT 'g' NOT NULL,
	"energy_kcal" real,
	"protein_g" real,
	"carbs_g" real,
	"fat_g" real,
	"fibre_g" real,
	"sugar_g" real,
	"added_sugar_g" real,
	"saturated_fat_g" real,
	"trans_fat_g" real,
	"sodium_mg" real,
	"caffeine_mg" real,
	"alcohol_g" real,
	"other_nutrients" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"found" boolean DEFAULT true NOT NULL,
	"license" text DEFAULT 'ODbL-1.0' NOT NULL,
	"attribution" text DEFAULT 'Open Food Facts contributors, https://world.openfoodfacts.org' NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "off_searches" (
	"query" text PRIMARY KEY NOT NULL,
	"codes" jsonb NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saved_meals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"meal_type" text,
	"note" text,
	"itemised" boolean DEFAULT true NOT NULL,
	"items" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usda_foods" (
	"fdc_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"brand" text,
	"data_type" text,
	"barcode" text,
	"serving_size" text,
	"serving_quantity" real,
	"basis_unit" text DEFAULT 'g' NOT NULL,
	"energy_kcal" real,
	"protein_g" real,
	"carbs_g" real,
	"fat_g" real,
	"fibre_g" real,
	"sugar_g" real,
	"added_sugar_g" real,
	"saturated_fat_g" real,
	"trans_fat_g" real,
	"sodium_mg" real,
	"caffeine_mg" real,
	"alcohol_g" real,
	"other_nutrients" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usda_searches" (
	"query" text PRIMARY KEY NOT NULL,
	"fdc_ids" jsonb NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_foods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"brand" text,
	"barcode" text,
	"serving_quantity" double precision NOT NULL,
	"serving_unit" text NOT NULL,
	"energy_kcal" real,
	"protein_g" real,
	"carbs_g" real,
	"fat_g" real,
	"fibre_g" real,
	"sugar_g" real,
	"added_sugar_g" real,
	"saturated_fat_g" real,
	"trans_fat_g" real,
	"sodium_mg" real,
	"caffeine_mg" real,
	"alcohol_g" real,
	"other_nutrients" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "strength_exercises" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"index" smallint NOT NULL,
	"name" text NOT NULL,
	"canonical_exercise_id" text,
	"superset_group" text,
	"notes" text
);
--> statement-breakpoint
CREATE TABLE "strength_sets" (
	"exercise_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"index" smallint NOT NULL,
	"set_type" text DEFAULT 'normal' NOT NULL,
	"load_type" text DEFAULT 'external' NOT NULL,
	"reps" smallint,
	"weight_kg" double precision,
	"rir" double precision,
	"rpe" double precision,
	"duration_s" double precision,
	CONSTRAINT "strength_sets_exercise_id_index_pk" PRIMARY KEY("exercise_id","index")
);
--> statement-breakpoint
CREATE TABLE "workout_curves" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"version" smallint NOT NULL,
	"power_w" jsonb NOT NULL,
	"pace_s" jsonb NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assistant_check_ins" (
	"user_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"last_check_in_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assistant_check_ins_user_id_client_id_pk" PRIMARY KEY("user_id","client_id")
);
--> statement-breakpoint
CREATE TABLE "goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"event_date" date,
	"sport" text,
	"distance_m" double precision,
	"priority" text,
	"target_time_s" integer,
	"description" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "planned_workout_pushes" (
	"planned_workout_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"user_id" uuid NOT NULL,
	"external_id" text,
	"state" text NOT NULL,
	"pushed_at" timestamp with time zone,
	"content_hash" text,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "planned_workout_pushes_planned_workout_id_provider_pk" PRIMARY KEY("planned_workout_id","provider")
);
--> statement-breakpoint
CREATE TABLE "planned_workouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"plan_id" uuid,
	"template_id" uuid,
	"name" text NOT NULL,
	"description" text,
	"sport" text NOT NULL,
	"sub_sport" text DEFAULT 'generic' NOT NULL,
	"scheduled_date" date NOT NULL,
	"time_of_day" text,
	"planned_duration_s" integer,
	"planned_distance_m" double precision,
	"planned_load" real,
	"status" text DEFAULT 'planned' NOT NULL,
	"status_note" text,
	"completed_event_id" uuid,
	"match_method" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "training_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"goal_id" uuid,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workout_push_settings" (
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workout_push_settings_user_id_provider_pk" PRIMARY KEY("user_id","provider")
);
--> statement-breakpoint
CREATE TABLE "workout_template_blocks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"template_id" uuid NOT NULL,
	"index" smallint NOT NULL,
	"name" text,
	"repeat_count" smallint DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workout_template_steps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"block_id" uuid NOT NULL,
	"index" smallint NOT NULL,
	"name" text,
	"intensity" text DEFAULT 'active' NOT NULL,
	"end_type" text NOT NULL,
	"end_value" double precision,
	"estimated_seconds" real,
	"targets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes" text,
	"swim" jsonb,
	"strength" jsonb
);
--> statement-breakpoint
CREATE TABLE "workout_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"sport" text NOT NULL,
	"sub_sport" text DEFAULT 'generic' NOT NULL,
	"environment" text,
	"estimated_duration_s" integer,
	"estimated_distance_m" double precision,
	"estimated_load" real,
	"in_library" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "backfill_state" jsonb;--> statement-breakpoint
ALTER TABLE "workout_details" ADD COLUMN "provider_training_stress" real;--> statement-breakpoint
ALTER TABLE "menstrual_cycle_details" ADD CONSTRAINT "menstrual_cycle_details_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hydration_details" ADD CONSTRAINT "hydration_details_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meal_details" ADD CONSTRAINT "meal_details_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meal_item_nutrients" ADD CONSTRAINT "meal_item_nutrients_meal_item_id_meal_items_id_fk" FOREIGN KEY ("meal_item_id") REFERENCES "public"."meal_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meal_items" ADD CONSTRAINT "meal_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meal_items" ADD CONSTRAINT "meal_items_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nutrition_goals" ADD CONSTRAINT "nutrition_goals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_meals" ADD CONSTRAINT "saved_meals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_foods" ADD CONSTRAINT "user_foods_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strength_exercises" ADD CONSTRAINT "strength_exercises_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strength_exercises" ADD CONSTRAINT "strength_exercises_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strength_sets" ADD CONSTRAINT "strength_sets_exercise_id_strength_exercises_id_fk" FOREIGN KEY ("exercise_id") REFERENCES "public"."strength_exercises"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strength_sets" ADD CONSTRAINT "strength_sets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workout_curves" ADD CONSTRAINT "workout_curves_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workout_curves" ADD CONSTRAINT "workout_curves_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_check_ins" ADD CONSTRAINT "assistant_check_ins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goals" ADD CONSTRAINT "goals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_workout_pushes" ADD CONSTRAINT "planned_workout_pushes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_workouts" ADD CONSTRAINT "planned_workouts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_workouts" ADD CONSTRAINT "planned_workouts_plan_id_training_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."training_plans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_workouts" ADD CONSTRAINT "planned_workouts_template_id_workout_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."workout_templates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_workouts" ADD CONSTRAINT "planned_workouts_completed_event_id_events_id_fk" FOREIGN KEY ("completed_event_id") REFERENCES "public"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_plans" ADD CONSTRAINT "training_plans_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_plans" ADD CONSTRAINT "training_plans_goal_id_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "public"."goals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workout_push_settings" ADD CONSTRAINT "workout_push_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workout_template_blocks" ADD CONSTRAINT "workout_template_blocks_template_id_workout_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."workout_templates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workout_template_steps" ADD CONSTRAINT "workout_template_steps_block_id_workout_template_blocks_id_fk" FOREIGN KEY ("block_id") REFERENCES "public"."workout_template_blocks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workout_templates" ADD CONSTRAINT "workout_templates_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sync_runs_connection_started_idx" ON "sync_runs" USING btree ("connection_id","started_at");--> statement-breakpoint
CREATE INDEX "meal_items_event_idx" ON "meal_items" USING btree ("event_id","position");--> statement-breakpoint
CREATE INDEX "meal_items_user_idx" ON "meal_items" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "nutrition_goals_user_date_uq" ON "nutrition_goals" USING btree ("user_id","effective_from");--> statement-breakpoint
CREATE INDEX "saved_meals_user_idx" ON "saved_meals" USING btree ("user_id","name");--> statement-breakpoint
CREATE INDEX "user_foods_user_idx" ON "user_foods" USING btree ("user_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "strength_exercises_event_index_uq" ON "strength_exercises" USING btree ("event_id","index");--> statement-breakpoint
CREATE INDEX "strength_exercises_user_idx" ON "strength_exercises" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "strength_sets_user_idx" ON "strength_sets" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "workout_curves_user_idx" ON "workout_curves" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "goals_user_date_idx" ON "goals" USING btree ("user_id","event_date");--> statement-breakpoint
CREATE INDEX "planned_workout_pushes_user_idx" ON "planned_workout_pushes" USING btree ("user_id","provider");--> statement-breakpoint
CREATE INDEX "planned_workouts_user_date_idx" ON "planned_workouts" USING btree ("user_id","scheduled_date");--> statement-breakpoint
CREATE INDEX "planned_workouts_event_idx" ON "planned_workouts" USING btree ("completed_event_id");--> statement-breakpoint
CREATE INDEX "training_plans_user_dates_idx" ON "training_plans" USING btree ("user_id","start_date");--> statement-breakpoint
CREATE UNIQUE INDEX "workout_template_blocks_order_uq" ON "workout_template_blocks" USING btree ("template_id","index");--> statement-breakpoint
CREATE UNIQUE INDEX "workout_template_steps_order_uq" ON "workout_template_steps" USING btree ("block_id","index");--> statement-breakpoint
CREATE INDEX "workout_templates_user_idx" ON "workout_templates" USING btree ("user_id","in_library");