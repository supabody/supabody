import {
  HEADLINE_KEYS, type HeadlineNutrient, type MealType, NUTRITION_GOAL_KEYS, type NutrientValues, type NutritionGoalValues, type OtherNutrientValues, isSparseNutrient, otherNutrient,
} from "@dynadash/shared";
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { events, hydrationDetails, mealDetails, mealItemNutrients, mealItems, nutritionGoals, savedMeals, userFoods } from "../db/schema/index.js";
import type { MealItemRecord, MealRecord } from "../ingest/nutrition.js";
import { addDays } from "../ingest/time.js";

/** Sums of the headline nutrients, and which of them are known to be undercounted. */
export interface NutrientTotals {
  /** Sum of the values that were recorded. Null = no item had a value. */
  totals: NutrientValues;
  /** Nutrients where some items had a value and others did not: the total is a lower bound. */
  incomplete: HeadlineNutrient[];
}

const round = (value: number) => Number(value.toFixed(1));

/** Adds up items without treating a missing value as zero. */
export function sumNutrients(items: Array<{ nutrients: NutrientValues }>): NutrientTotals {
  const totals = {} as NutrientValues;
  const incomplete: HeadlineNutrient[] = [];
  for (const key of HEADLINE_KEYS) {
    const known = items.flatMap((item) => (item.nutrients[key] === null ? [] : [item.nutrients[key]]));
    totals[key] = known.length ? round(known.reduce((sum, value) => sum + value, 0)) : null;
    // Sparse nutrients (caffeine, alcohol, trans fat) are given only where a food has them: their sum is not an undercount.
    if (known.length > 0 && known.length < items.length && !isSparseNutrient(key)) incomplete.push(key);
  }
  return { totals, incomplete };
}

const pickNutrients = (row: NutrientValues): NutrientValues => Object.fromEntries(HEADLINE_KEYS.map((key) => [key, row[key]])) as NutrientValues;

async function loadItems(db: Db, eventIds: string[]): Promise<Map<string, MealItemRecord[]>> {
  const byEvent = new Map<string, MealItemRecord[]>();
  if (eventIds.length === 0) return byEvent;
  const rows = await db.select().from(mealItems).where(inArray(mealItems.eventId, eventIds)).orderBy(asc(mealItems.position));
  const tail = rows.length ? await db.select().from(mealItemNutrients).where(inArray(mealItemNutrients.mealItemId, rows.map((row) => row.id))) : [];
  const tailByItem = new Map<string, OtherNutrientValues>();
  for (const row of tail) tailByItem.set(row.mealItemId, { ...tailByItem.get(row.mealItemId), [row.nutrient]: row.amount });
  for (const row of rows) {
    const list = byEvent.get(row.eventId) ?? [];
    list.push({
      id: row.id, name: row.name, quantity: row.quantity, unit: row.unit, foodSource: row.foodSource, foodId: row.foodId, barcode: row.barcode,
      nutrients: pickNutrients(row), otherNutrients: tailByItem.get(row.id) ?? {}, nutrientSources: row.nutrientSources,
    });
    byEvent.set(row.eventId, list);
  }
  return byEvent;
}

export interface Meal extends MealRecord, NutrientTotals {
  date: string;
  deleted: boolean;
}

function toMeal(event: typeof events.$inferSelect, details: typeof mealDetails.$inferSelect, items: MealItemRecord[]): Meal {
  return {
    id: event.id, name: event.name, at: event.startAt.toISOString(), utcOffsetSeconds: event.utcOffsetSeconds ?? 0, timeZone: event.timeZone, date: event.localDate,
    mealType: details.mealType, note: details.note, itemised: details.itemised, savedMealId: details.savedMealId, deleted: event.deletedAt !== null, items, ...sumNutrients(items),
  };
}

/** One meal the user owns, deleted or not; null when there is none. */
export async function getMeal(db: Db, userId: string, id: string): Promise<Meal | null> {
  const [row] = await db
    .select({ event: events, details: mealDetails })
    .from(events)
    .innerJoin(mealDetails, eq(mealDetails.eventId, events.id))
    .where(and(eq(events.id, id), eq(events.userId, userId), eq(events.category, "meal")));
  if (!row) return null;
  return toMeal(row.event, row.details, (await loadItems(db, [id])).get(id) ?? []);
}

/** Meals eaten on the given local dates, earliest first, with their items. */
export async function listMeals(db: Db, userId: string, from: string, to: string): Promise<Meal[]> {
  const rows = await db
    .select({ event: events, details: mealDetails })
    .from(events)
    .innerJoin(mealDetails, eq(mealDetails.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "meal"), isNull(events.deletedAt), gte(events.localDate, from), lte(events.localDate, to)))
    .orderBy(asc(events.startAt));
  const items = await loadItems(db, rows.map((row) => row.event.id));
  return rows.map((row) => toMeal(row.event, row.details, items.get(row.event.id) ?? []));
}

/** The user's meals with these ids that are not deleted, in no particular order. */
export async function listMealsByIds(db: Db, userId: string, ids: string[]): Promise<Meal[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ event: events, details: mealDetails })
    .from(events)
    .innerJoin(mealDetails, eq(mealDetails.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "meal"), isNull(events.deletedAt), inArray(events.id, ids)));
  const items = await loadItems(db, rows.map((row) => row.event.id));
  return rows.map((row) => toMeal(row.event, row.details, items.get(row.event.id) ?? []));
}

export interface WaterEntry {
  id: string;
  at: string;
  utcOffsetSeconds: number;
  date: string;
  volumeMl: number;
  deleted: boolean;
}

export async function listWater(db: Db, userId: string, from: string, to: string): Promise<WaterEntry[]> {
  const rows = await db
    .select({ event: events, volumeMl: hydrationDetails.volumeMl })
    .from(events)
    .innerJoin(hydrationDetails, eq(hydrationDetails.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "hydration"), isNull(events.deletedAt), gte(events.localDate, from), lte(events.localDate, to)))
    .orderBy(asc(events.startAt));
  return rows.map(({ event, volumeMl }) => ({ id: event.id, at: event.startAt.toISOString(), utcOffsetSeconds: event.utcOffsetSeconds ?? 0, date: event.localDate, volumeMl, deleted: false }));
}

export async function getWater(db: Db, userId: string, id: string): Promise<WaterEntry | null> {
  const [row] = await db
    .select({ event: events, volumeMl: hydrationDetails.volumeMl })
    .from(events)
    .innerJoin(hydrationDetails, eq(hydrationDetails.eventId, events.id))
    .where(and(eq(events.id, id), eq(events.userId, userId), eq(events.category, "hydration")));
  if (!row) return null;
  return { id: row.event.id, at: row.event.startAt.toISOString(), utcOffsetSeconds: row.event.utcOffsetSeconds ?? 0, date: row.event.localDate, volumeMl: row.volumeMl, deleted: row.event.deletedAt !== null };
}

export interface NutritionGoals extends NutritionGoalValues {
  effectiveFrom: string;
}

const goalValues = (row: typeof nutritionGoals.$inferSelect): NutritionGoals => ({
  effectiveFrom: row.effectiveFrom,
  ...(Object.fromEntries(NUTRITION_GOAL_KEYS.map((key) => [key, row[key]])) as NutritionGoalValues),
});

/** Every set of targets the user has had, newest first. */
export async function getGoalHistory(db: Db, userId: string): Promise<NutritionGoals[]> {
  const rows = await db.select().from(nutritionGoals).where(eq(nutritionGoals.userId, userId)).orderBy(desc(nutritionGoals.effectiveFrom));
  return rows.map(goalValues);
}

/** The targets in force on a date: the latest entry starting on or before it. Null before the first entry. */
export const goalsOn = (history: NutritionGoals[], localDate: string): NutritionGoals | null => history.find((goals) => goals.effectiveFrom <= localDate) ?? null;

export interface NutritionDay extends NutrientTotals {
  date: string;
  meals: number;
  /** Millilitres of water logged; null when none was logged that day. */
  waterMl: number | null;
  goals: NutritionGoals | null;
}

/**
 * Per-day totals by local date. Only days with a meal or water entry appear:
 * a day that is absent has nothing logged, which is not the same as zero.
 */
export async function getNutritionDays(db: Db, userId: string, from: string, to: string): Promise<NutritionDay[]> {
  const column = (key: HeadlineNutrient) => sql.raw(`mi.${mealItems[key].name}`);
  const sums = HEADLINE_KEYS.map((key) => sql`sum(${column(key)})::float8 as ${sql.raw(`"${key}"`)}, count(${column(key)})::int as ${sql.raw(`"${key}_n"`)}`);
  const food = await db.execute(sql`
    select e.local_date as date, count(distinct e.id)::int as meals, count(*)::int as items, ${sql.join(sums, sql`, `)}
    from events e join meal_items mi on mi.event_id = e.id
    where e.user_id = ${userId}::uuid and e.category = 'meal' and e.deleted_at is null and e.local_date between ${from}::date and ${to}::date
    group by e.local_date`);
  const water = await db.execute(sql`
    select e.local_date as date, sum(h.volume_ml)::float8 as ml
    from events e join hydration_details h on h.event_id = e.id
    where e.user_id = ${userId}::uuid and e.category = 'hydration' and e.deleted_at is null and e.local_date between ${from}::date and ${to}::date
    group by e.local_date`);
  const history = await getGoalHistory(db, userId);
  // A `date` column arrives as text (YYYY-MM-DD): drizzle switches off the driver's conversion to Date, also for raw SQL.
  const day = (value: unknown) => String(value).slice(0, 10);
  const days = new Map<string, NutritionDay>();
  const blank = (date: string): NutritionDay => ({
    date, meals: 0, totals: Object.fromEntries(HEADLINE_KEYS.map((key) => [key, null])) as NutrientValues, incomplete: [], waterMl: null, goals: goalsOn(history, date),
  });
  for (const row of food.rows as Array<Record<string, unknown>>) {
    const entry = blank(day(row.date));
    entry.meals = row.meals as number;
    for (const key of HEADLINE_KEYS) {
      const known = row[`${key}_n`] as number;
      entry.totals[key] = known > 0 ? round(row[key] as number) : null;
      if (known > 0 && known < (row.items as number) && !isSparseNutrient(key)) entry.incomplete.push(key);
    }
    days.set(entry.date, entry);
  }
  for (const row of water.rows as Array<{ date: unknown; ml: number }>) {
    const date = day(row.date);
    const entry = days.get(date) ?? blank(date);
    entry.waterMl = Math.round(row.ml);
    days.set(date, entry);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Long-tail nutrients summed over a range of local dates. Most items carry none, so each sum says how many items it rests on. */
export async function getOtherNutrientTotals(db: Db, userId: string, from: string, to: string) {
  const rows = await db.execute(sql`
    select n.nutrient, sum(n.amount)::float8 as amount, count(*)::int as items
    from events e join meal_items mi on mi.event_id = e.id join meal_item_nutrients n on n.meal_item_id = mi.id
    where e.user_id = ${userId}::uuid and e.category = 'meal' and e.deleted_at is null and e.local_date between ${from}::date and ${to}::date
    group by n.nutrient order by n.nutrient`);
  const [count] = (await db.execute(sql`
    select count(*)::int as items from events e join meal_items mi on mi.event_id = e.id
    where e.user_id = ${userId}::uuid and e.category = 'meal' and e.deleted_at is null and e.local_date between ${from}::date and ${to}::date`)).rows as Array<{ items: number }>;
  return {
    itemsLogged: count?.items ?? 0,
    nutrients: (rows.rows as Array<{ nutrient: string; amount: number; items: number }>).map((row) => ({
      nutrient: row.nutrient, amount: Number(row.amount.toPrecision(4)), unit: otherNutrient(row.nutrient)?.unit ?? "", itemsWithValue: row.items,
    })),
  };
}

type UserFoodRow = typeof userFoods.$inferSelect;
const toUserFood = (row: UserFoodRow) => ({
  id: row.id, name: row.name, brand: row.brand, barcode: row.barcode, servingQuantity: row.servingQuantity, servingUnit: row.servingUnit,
  nutrients: pickNutrients(row), otherNutrients: row.otherNutrients,
});
export type UserFood = ReturnType<typeof toUserFood>;

export async function listUserFoods(db: Db, userId: string, search?: string): Promise<UserFood[]> {
  const pattern = search ? `%${search.replace(/[\\%_]/g, "\\$&")}%` : null;
  const rows = await db
    .select()
    .from(userFoods)
    .where(and(eq(userFoods.userId, userId), pattern ? sql`(${userFoods.name} ilike ${pattern} or ${userFoods.brand} ilike ${pattern})` : undefined))
    .orderBy(asc(userFoods.name));
  return rows.map(toUserFood);
}

export async function getUserFood(db: Db, userId: string, id: string): Promise<UserFood | null> {
  const [row] = await db.select().from(userFoods).where(and(eq(userFoods.id, id), eq(userFoods.userId, userId)));
  return row ? toUserFood(row) : null;
}

export async function findUserFoodByBarcode(db: Db, userId: string, barcode: string): Promise<UserFood | null> {
  const [row] = await db.select().from(userFoods).where(and(eq(userFoods.userId, userId), eq(userFoods.barcode, barcode))).limit(1);
  return row ? toUserFood(row) : null;
}

export async function listSavedMeals(db: Db, userId: string) {
  const rows = await db.select().from(savedMeals).where(eq(savedMeals.userId, userId)).orderBy(sql`lower(${savedMeals.name})`, asc(savedMeals.id));
  return rows.map((row) => ({ id: row.id, name: row.name, mealType: row.mealType as MealType | null, note: row.note, itemised: row.itemised, items: row.items, ...sumNutrients(row.items) }));
}
export type SavedMeal = Awaited<ReturnType<typeof listSavedMeals>>[number];

export async function getSavedMeal(db: Db, userId: string, id: string): Promise<SavedMeal | null> {
  return (await listSavedMeals(db, userId)).find((meal) => meal.id === id) ?? null;
}

/**
 * A few lines for get_overview: today so far, how regularly meals are logged and the
 * targets in force. Returns {} when the user has never logged food or water and has
 * no targets, so the overview stays short for people who do not track nutrition.
 */
export async function nutritionOverview(db: Db, userId: string, today: string, options: { alcohol: boolean }): Promise<{ nutrition?: Record<string, unknown> }> {
  const [latest] = await db
    .select({ date: events.localDate })
    .from(events)
    .where(and(eq(events.userId, userId), inArray(events.category, ["meal", "hydration"]), isNull(events.deletedAt)))
    .orderBy(desc(events.localDate))
    .limit(1);
  const goals = goalsOn(await getGoalHistory(db, userId), today);
  if (!latest && !goals) return {};
  const week = await getNutritionDays(db, userId, addDays(today, -6), today);
  const now = week.find((entry) => entry.date === today);
  return {
    nutrition: {
      latestEntryDate: latest?.date ?? null,
      daysWithMealsLast7: week.filter((entry) => entry.meals > 0).length,
      today: now ? { meals: now.meals, energyKcal: now.totals.energyKcal, proteinG: now.totals.proteinG, waterMl: now.waterMl } : null,
      // While alcohol tracking is off its goal is hidden, like every other alcohol figure.
      goals: goals ? Object.fromEntries(Object.entries(goals).filter(([key, value]) => value !== null && (options.alcohol || key !== "alcoholG"))) : null,
      note: "Estimates. Use get_nutrition_summary for details.",
    },
  };
}
