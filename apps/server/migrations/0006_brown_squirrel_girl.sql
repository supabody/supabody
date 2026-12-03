ALTER TABLE "profiles" ADD COLUMN "alcohol_tracking" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "alcohol_unit" text DEFAULT 'us' NOT NULL;--> statement-breakpoint
ALTER TABLE "meal_items" ADD COLUMN "nutrient_sources" jsonb;--> statement-breakpoint
ALTER TABLE "nutrition_goals" ADD COLUMN "sugar_g" real;--> statement-breakpoint
ALTER TABLE "nutrition_goals" ADD COLUMN "added_sugar_g" real;--> statement-breakpoint
ALTER TABLE "nutrition_goals" ADD COLUMN "saturated_fat_g" real;--> statement-breakpoint
ALTER TABLE "nutrition_goals" ADD COLUMN "alcohol_g" real;--> statement-breakpoint
ALTER TABLE "nutrition_goals" ADD COLUMN "caffeine_mg" real;--> statement-breakpoint
ALTER TABLE "nutrition_goals" ADD COLUMN "sodium_mg" real;--> statement-breakpoint
ALTER TABLE "nutrition_goals" ADD COLUMN "target_weight_kg" real;--> statement-breakpoint
ALTER TABLE "off_products" ADD COLUMN "added_sugar_estimated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "usda_foods" ADD COLUMN "portions" jsonb;