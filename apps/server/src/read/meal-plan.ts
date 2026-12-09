import { and, asc, count, eq, gte, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { plannedMeals } from "../db/schema/index.js";
import type { PlannedMealRecord } from "../ingest/meal-plan.js";
import type { GoalLine } from "@supabody/shared";
import { countedActiveEnergy } from "./body.js";
import { type NutrientTotals, type NutritionDay, getGoalHistory, getNutritionDays, goalsOn, sumNutrients } from "./nutrition.js";
import { judgeDay, projectDay } from "./nutrition-progress.js";

/** A planned meal as read: "missed" when it is still planned and its date has passed. */
export interface PlannedMeal extends PlannedMealRecord, NutrientTotals {
  state: "planned" | "logged" | "missed";
}

const toRecord = (row: typeof plannedMeals.$inferSelect): PlannedMealRecord => ({
  id: row.id, plannedDate: row.plannedDate, plannedTime: row.plannedTime, mealType: row.mealType, name: row.name, note: row.note, itemised: row.itemised,
  savedMealId: row.savedMealId, items: row.items, status: row.status, loggedEventId: row.loggedEventId, idempotencyKey: row.idempotencyKey,
});

const withState = (record: PlannedMealRecord, today: string): PlannedMeal => ({
  ...record,
  ...sumNutrients(record.items),
  state: record.status === "logged" ? "logged" : record.plannedDate < today ? "missed" : "planned",
});

/** Planned meals between two local dates, in date and time order (no time sorts last in its day). */
export async function listPlannedMeals(db: Db, userId: string, from: string, to: string, today: string): Promise<PlannedMeal[]> {
  const rows = await db
    .select()
    .from(plannedMeals)
    .where(and(eq(plannedMeals.userId, userId), gte(plannedMeals.plannedDate, from), lte(plannedMeals.plannedDate, to)))
    .orderBy(asc(plannedMeals.plannedDate), sql`${plannedMeals.plannedTime} asc nulls last`, asc(plannedMeals.createdAt));
  return rows.map((row) => withState(toRecord(row), today));
}

export async function getPlannedMeal(db: Db, userId: string, id: string, today: string): Promise<PlannedMeal | null> {
  const [row] = await db.select().from(plannedMeals).where(and(eq(plannedMeals.id, id), eq(plannedMeals.userId, userId)));
  return row ? withState(toRecord(row), today) : null;
}

/** The plans written by the call that carried this key (the key sits on the batch's first row). */
export async function findPlannedBatchByKey(db: Db, userId: string, key: string): Promise<PlannedMealRecord | null> {
  const [row] = await db.select().from(plannedMeals).where(and(eq(plannedMeals.userId, userId), eq(plannedMeals.idempotencyKey, key)));
  return row ? toRecord(row) : null;
}

/** How many plans are still open (planned, not logged): the per-user limit counts these. */
export async function countOpenPlannedMeals(db: Db, userId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(plannedMeals).where(and(eq(plannedMeals.userId, userId), eq(plannedMeals.status, "planned")));
  return row?.n ?? 0;
}

/** Totals of each day's open plans (planned or missed, not logged), for the projection. */
export function plannedTotalsByDay(meals: PlannedMeal[]): Map<string, NutrientTotals & { meals: number }> {
  const byDay = new Map<string, PlannedMeal[]>();
  for (const meal of meals) if (meal.status === "planned") byDay.set(meal.plannedDate, [...(byDay.get(meal.plannedDate) ?? []), meal]);
  return new Map([...byDay].map(([date, list]) => [date, { ...sumNutrients(list.flatMap((meal) => meal.items)), meals: list.length }]));
}

export interface MealPlanDay {
  date: string;
  /** Every plan on the day: open, missed and those already logged. */
  meals: PlannedMeal[];
  /** The day as logged so far plus its open plans; null on a day before today. */
  projection: { day: NutritionDay; lines: GoalLine[] } | null;
}

/**
 * Planned meals by day, each day from today on with its projection: the meals logged so far
 * plus the open plans, judged against the goals in force that day. Exercise energy counts
 * only where it is recorded, so a day ahead is judged on intake alone. Days with nothing
 * planned are left out.
 */
export async function getMealPlanDays(db: Db, userId: string, from: string, to: string, today: string, options: { alcohol: boolean; onlyDates?: ReadonlySet<string> }): Promise<MealPlanDay[]> {
  const [meals, logged, history, active] = await Promise.all([
    listPlannedMeals(db, userId, from, to, today),
    getNutritionDays(db, userId, from, to),
    getGoalHistory(db, userId),
    countedActiveEnergy(db, userId, from, to),
  ]);
  const loggedByDay = new Map(logged.map((day) => [day.date, day]));
  const planned = plannedTotalsByDay(meals);
  const byDay = new Map<string, PlannedMeal[]>();
  for (const meal of meals) {
    if (options.onlyDates && !options.onlyDates.has(meal.plannedDate)) continue;
    byDay.set(meal.plannedDate, [...(byDay.get(meal.plannedDate) ?? []), meal]);
  }
  return [...byDay].map(([date, list]) => {
    if (date < today) return { date, meals: list, projection: null };
    const goals = goalsOn(history, date);
    const day = projectDay(loggedByDay.get(date) ?? null, planned.get(date) ?? { ...sumNutrients([]), meals: 0 }, date, goals);
    return { date, meals: list, projection: { day, lines: judgeDay(day, goals, { alcohol: options.alcohol, countedKcal: active.get(date)?.countedKcal }) } };
  });
}
