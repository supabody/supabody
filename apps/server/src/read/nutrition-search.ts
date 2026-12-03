import type { HeadlineNutrient, NutrientValues } from "@dynadash/shared";
import { type SQL, and, desc, eq, gte, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { events, mealDetails } from "../db/schema/index.js";
import { type Meal, type SavedMeal, listMealsByIds, listSavedMeals } from "./nutrition.js";

/**
 * Search of past meals by keyword, and their grouping into the variations a user
 * keeps eating. Grouping is by exact (normalised) title on purpose: fuzzy matching
 * would merge "porridge with raisins" and "porridge with banana", which is exactly
 * the difference worth showing.
 */

export const MAX_QUERY_TOKENS = 5;
/** A query as lower-case words; all of them must be found. */
export const queryTokens = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, MAX_QUERY_TOKENS);
const likePattern = (token: string) => `%${token.replace(/[\\%_]/g, "\\$&")}%`;

/** What a meal is called in listings: its title, or its items when it has none. */
export const mealLabel = (meal: Pick<Meal, "name" | "items">): string => meal.name ?? meal.items.map((item) => item.name).join(", ");
const groupKey = (label: string) => label.toLowerCase().trim().replace(/\s+/g, " ").replace(/[.,!]+$/, "");

/**
 * Meals of the last `days` days where, for at least one query, every word is in the
 * title, or every word is in the note, or every word is in the name of one item.
 * Newest first, at most `limit`.
 */
export async function searchMeals(db: Db, userId: string, queries: string[], options: { since: Date; limit: number }): Promise<Meal[]> {
  const alternatives = queries.map(queryTokens).filter((tokens) => tokens.length > 0);
  if (alternatives.length === 0) return [];
  const all = (column: SQL, tokens: string[]) => and(...tokens.map((token) => sql`${column} ilike ${likePattern(token)}`))!;
  const matches = alternatives.map((tokens) =>
    or(
      all(sql`${events.name}`, tokens),
      all(sql`${mealDetails.note}`, tokens),
      sql`exists (select 1 from meal_items mi where mi.event_id = ${events.id} and ${all(sql`mi.name`, tokens)})`,
    ),
  );
  const rows = await db
    .select({ id: events.id })
    .from(events)
    .innerJoin(mealDetails, eq(mealDetails.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "meal"), isNull(events.deletedAt), gte(events.startAt, options.since), or(...matches)))
    .orderBy(desc(events.startAt))
    .limit(options.limit);
  const meals = await listMealsByIds(db, userId, rows.map((row) => row.id));
  return meals.sort((a, b) => b.at.localeCompare(a.at));
}

export interface MealVariation {
  /** Title of the newest meal in the group, as it was written. */
  label: string;
  count: number;
  lastDate: string;
  /** The newest meal of the group: list_meals shows its items, save_meal can copy it. */
  lastMealId: string;
  /** Median of the meals that recorded each figure; a figure none recorded is absent. */
  typical: Partial<NutrientValues>;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const WHOLE: ReadonlySet<HeadlineNutrient> = new Set(["energyKcal", "caffeineMg", "sodiumMg"]);
const TYPICAL: HeadlineNutrient[] = ["energyKcal", "proteinG", "carbsG", "fatG", "saturatedFatG", "fibreG", "sugarG", "addedSugarG", "sodiumMg", "caffeineMg", "alcoholG"];

/** Groups meals (any order) into variations, most frequent first, ties to the most recent. */
export function groupVariations(meals: Meal[]): MealVariation[] {
  const groups = new Map<string, Meal[]>();
  for (const meal of meals) {
    const key = groupKey(mealLabel(meal));
    groups.set(key, [...(groups.get(key) ?? []), meal]);
  }
  const variations = [...groups.values()].map((group): MealVariation => {
    const newest = group.reduce((a, b) => (b.at > a.at ? b : a));
    const typical: Partial<NutrientValues> = {};
    for (const key of TYPICAL) {
      // Added sugar comes from the meals that recorded both sugar figures, so the pair stays consistent.
      const paired = key === "addedSugarG" ? group.filter((meal) => meal.totals.sugarG !== null && meal.totals.addedSugarG !== null) : [];
      const value = median((paired.length ? paired : group).flatMap((meal) => meal.totals[key] ?? []));
      if (value !== null) typical[key] = Number(value.toFixed(WHOLE.has(key) ? 0 : 1));
    }
    if (typical.addedSugarG != null && typical.sugarG != null) typical.addedSugarG = Math.min(typical.addedSugarG, typical.sugarG);
    return { label: mealLabel(newest), count: group.length, lastDate: newest.date, lastMealId: newest.id, typical };
  });
  return variations.sort((a, b) => b.count - a.count || b.lastDate.localeCompare(a.lastDate));
}

/** Saved meals where, for at least one query, every word is in the name, in the note, or in the name of one item. By name. */
export async function searchSavedMeals(db: Db, userId: string, queries: string[]): Promise<SavedMeal[]> {
  const alternatives = queries.map(queryTokens).filter((tokens) => tokens.length > 0);
  const has = (text: string | null, tokens: string[]) => text !== null && tokens.every((token) => text.toLowerCase().includes(token));
  return (await listSavedMeals(db, userId)).filter((meal) =>
    alternatives.some((tokens) => has(meal.name, tokens) || has(meal.note, tokens) || (meal.itemised && meal.items.some((item) => has(item.name, tokens)))),
  );
}
