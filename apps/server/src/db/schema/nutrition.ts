import type { MealType, NutrientSources, NutrientValues, OtherNutrientValues } from "@supabody/shared";
import { date, doublePrecision, index, jsonb, pgTable, primaryKey, real, smallint, text, timestamp, boolean, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { events } from "./data.js";

const tz = (name: string) => timestamp(name, { withTimezone: true });
const userRef = () =>
  uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });

/** The headline nutrients as typed columns, units in the names. Null = not measured. */
const nutrientColumns = () => ({
  energyKcal: real("energy_kcal"),
  proteinG: real("protein_g"),
  carbsG: real("carbs_g"),
  fatG: real("fat_g"),
  fibreG: real("fibre_g"),
  sugarG: real("sugar_g"),
  addedSugarG: real("added_sugar_g"),
  saturatedFatG: real("saturated_fat_g"),
  transFatG: real("trans_fat_g"),
  sodiumMg: real("sodium_mg"),
  caffeineMg: real("caffeine_mg"),
  alcoholG: real("alcohol_g"),
});

/** Where an item's figures came from. Open Food Facts data stays marked as such (ODbL attribution). */
export const FOOD_SOURCES = ["open_food_facts", "usda", "user_food"] as const;
export type FoodSource = (typeof FOOD_SOURCES)[number];

/** A meal is an event (category "meal", start = end = when it was eaten) plus this row. */
export const mealDetails = pgTable("meal_details", {
  eventId: uuid("event_id")
    .primaryKey()
    .references(() => events.id, { onDelete: "cascade" }),
  mealType: text("meal_type").$type<MealType>().notNull().default("other"),
  note: text("note"),
  /** False when only totals for the whole meal were given: it then has exactly one item holding them. */
  itemised: boolean("itemised").notNull().default(true),
  savedMealId: uuid("saved_meal_id"),
});

/** What was eaten. Every nutrient figure of a meal lives here and nowhere else. */
export const mealItems = pgTable(
  "meal_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    position: smallint("position").notNull(),
    name: text("name").notNull(),
    quantity: doublePrecision("quantity"),
    /** g, ml, serving, or a household measure such as "slice". */
    unit: text("unit"),
    foodSource: text("food_source").$type<FoodSource>(),
    /** Open Food Facts code, USDA FDC id or user food id, by foodSource. */
    foodId: text("food_id"),
    barcode: text("barcode"),
    ...nutrientColumns(),
    /** Where each nutrient value came from. Null = recorded before sources were kept. */
    nutrientSources: jsonb("nutrient_sources").$type<NutrientSources>(),
  },
  (t) => [index("meal_items_event_idx").on(t.eventId, t.position), index("meal_items_user_idx").on(t.userId)],
);

/** Long-tail nutrients of a meal item, in the unit the catalogue fixes for each code (mg or µg for most). */
export const mealItemNutrients = pgTable(
  "meal_item_nutrients",
  {
    mealItemId: uuid("meal_item_id")
      .notNull()
      .references(() => mealItems.id, { onDelete: "cascade" }),
    /** A code from OTHER_NUTRIENTS in @supabody/shared. */
    nutrient: text("nutrient").notNull(),
    amount: doublePrecision("amount").notNull(),
  },
  (t) => [primaryKey({ columns: [t.mealItemId, t.nutrient] })],
);

/** Water drunk: an event (category "hydration") plus the volume. */
export const hydrationDetails = pgTable("hydration_details", {
  eventId: uuid("event_id")
    .primaryKey()
    .references(() => events.id, { onDelete: "cascade" }),
  volumeMl: real("volume_ml").notNull(),
});

/** A food the user defined. Nutrient figures are for servingQuantity servingUnit (e.g. 100 g, or 1 bar). */
export const userFoods = pgTable(
  "user_foods",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    name: text("name").notNull(),
    brand: text("brand"),
    barcode: text("barcode"),
    servingQuantity: doublePrecision("serving_quantity").notNull(),
    servingUnit: text("serving_unit").notNull(),
    ...nutrientColumns(),
    otherNutrients: jsonb("other_nutrients").$type<OtherNutrientValues>().notNull().default({}),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [index("user_foods_user_idx").on(t.userId, t.name)],
);

export interface SavedMealItem {
  name: string;
  quantity: number | null;
  unit: string | null;
  foodSource: FoodSource | null;
  foodId: string | null;
  barcode: string | null;
  nutrients: NutrientValues;
  otherNutrients: OtherNutrientValues;
  /** Where each nutrient value came from; absent or null when that was not recorded. */
  nutrientSources?: NutrientSources | null;
}

/** One listed portion of a database food, e.g. "1 cup, sliced" = 150 g. */
export interface FoodPortion {
  label: string;
  grams: number;
}

/** A meal the user eats often, kept as a template to log again. */
export const savedMeals = pgTable(
  "saved_meals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    name: text("name").notNull(),
    mealType: text("meal_type").$type<MealType>(),
    note: text("note"),
    itemised: boolean("itemised").notNull().default(true),
    items: jsonb("items").$type<SavedMealItem[]>().notNull(),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [index("saved_meals_user_idx").on(t.userId, t.name)],
);

export const PLANNED_MEAL_STATUSES = ["planned", "logged"] as const;
export type PlannedMealStatus = (typeof PLANNED_MEAL_STATUSES)[number];

/**
 * A meal put on the calendar ahead of time. Never an event: it is in no total, goal line, trend or
 * listing until confirm_planned_meal logs it as a meal. "Missed" (still planned, date before today)
 * is derived at read time; housekeeping removes rows a week past their date.
 */
export const plannedMeals = pgTable(
  "planned_meals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    plannedDate: date("planned_date", { mode: "string" }).notNull(),
    /** Local "HH:MM", or null for sometime that day. */
    plannedTime: text("planned_time"),
    mealType: text("meal_type").$type<MealType>().notNull().default("other"),
    name: text("name").notNull(),
    note: text("note"),
    itemised: boolean("itemised").notNull().default(true),
    savedMealId: uuid("saved_meal_id").references(() => savedMeals.id, { onDelete: "set null" }),
    items: jsonb("items").$type<SavedMealItem[]>().notNull(),
    status: text("status").$type<PlannedMealStatus>().notNull().default("planned"),
    loggedEventId: uuid("logged_event_id").references(() => events.id, { onDelete: "set null" }),
    idempotencyKey: text("idempotency_key"),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("planned_meals_user_date_idx").on(t.userId, t.plannedDate),
    uniqueIndex("planned_meals_user_key_idx").on(t.userId, t.idempotencyKey),
  ],
);

/** Daily targets, with history so earlier days keep the targets that applied then. */
export const nutritionGoals = pgTable(
  "nutrition_goals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    energyKcal: real("energy_kcal"),
    proteinG: real("protein_g"),
    carbsG: real("carbs_g"),
    fatG: real("fat_g"),
    fibreG: real("fibre_g"),
    waterMl: real("water_ml"),
    /** Limits to stay under; 0 is a real limit. */
    sugarG: real("sugar_g"),
    addedSugarG: real("added_sugar_g"),
    saturatedFatG: real("saturated_fat_g"),
    alcoholG: real("alcohol_g"),
    caffeineMg: real("caffeine_mg"),
    sodiumMg: real("sodium_mg"),
    /** A standing target, not a daily one. */
    targetWeightKg: real("target_weight_kg"),
    createdAt: tz("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("nutrition_goals_user_date_uq").on(t.userId, t.effectiveFrom)],
);

/**
 * Cache of Open Food Facts products. Kept in its own tables because the data is
 * under the Open Database License (share-alike, attribution): nothing else is
 * mixed in, and every row carries its licence and source address. Not user data.
 */
export const offProducts = pgTable("off_products", {
  /** The barcode, as Open Food Facts normalises it. */
  code: text("code").primaryKey(),
  name: text("name"),
  brand: text("brand"),
  servingSize: text("serving_size"),
  /** Grams or millilitres in one serving, when the product states it. */
  servingQuantity: real("serving_quantity"),
  /** Figures below are per 100 g or per 100 ml. */
  basisUnit: text("basis_unit", { enum: ["g", "ml"] }).notNull().default("g"),
  ...nutrientColumns(),
  otherNutrients: jsonb("other_nutrients").$type<OtherNutrientValues>().notNull().default({}),
  /** True when Open Food Facts worked the added sugar out from the ingredients instead of reading it off the label. */
  addedSugarEstimated: boolean("added_sugar_estimated").notNull().default(false),
  /** False when Open Food Facts has no product with this code (remembered so it is not asked again at once). */
  found: boolean("found").notNull().default(true),
  license: text("license").notNull().default("ODbL-1.0"),
  attribution: text("attribution").notNull().default("Open Food Facts contributors, https://world.openfoodfacts.org"),
  fetchedAt: tz("fetched_at").notNull().defaultNow(),
});

/** Which products an Open Food Facts text search returned, in order. */
export const offSearches = pgTable("off_searches", {
  query: text("query").primaryKey(),
  codes: jsonb("codes").$type<string[]>().notNull(),
  fetchedAt: tz("fetched_at").notNull().defaultNow(),
});

/** Cache of USDA FoodData Central foods (public domain, CC0). Figures are per 100 g. Not user data. */
export const usdaFoods = pgTable("usda_foods", {
  fdcId: text("fdc_id").primaryKey(),
  name: text("name").notNull(),
  brand: text("brand"),
  dataType: text("data_type"),
  barcode: text("barcode"),
  servingSize: text("serving_size"),
  servingQuantity: real("serving_quantity"),
  basisUnit: text("basis_unit", { enum: ["g", "ml"] }).notNull().default("g"),
  ...nutrientColumns(),
  otherNutrients: jsonb("other_nutrients").$type<OtherNutrientValues>().notNull().default({}),
  /** Portion sizes FoodData Central lists for the food. Null until the food's own record was fetched (a search does not carry them). */
  portions: jsonb("portions").$type<FoodPortion[]>(),
  fetchedAt: tz("fetched_at").notNull().defaultNow(),
});

export const usdaSearches = pgTable("usda_searches", {
  query: text("query").primaryKey(),
  fdcIds: jsonb("fdc_ids").$type<string[]>().notNull(),
  fetchedAt: tz("fetched_at").notNull().defaultNow(),
});
