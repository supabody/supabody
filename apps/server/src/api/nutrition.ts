import type { NutrientValues } from "@supabody/shared";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { events, hydrationDetails, mealDetails, mealItemNutrients, mealItems, nutritionGoals, plannedMeals, savedMeals, userFoods } from "../db/schema/index.js";
import { mealImportsExport } from "../ingest/nutrition-import.js";
import { addDays, localDateInZone } from "../ingest/time.js";
import { mealSources } from "../nutrition/meal-rules.js";
import { type Meal, type NutritionDay, type NutritionGoals, getNutritionDays, listMeals, listWater } from "../read/nutrition.js";
import { type MealPlanDay, type PlannedMeal, getMealPlanDays, listPlannedMeals } from "../read/meal-plan.js";
import { getGoalProgress } from "../read/nutrition-progress.js";
import type { AppEnv } from "./context.js";
import { readProfile } from "./profile.js";
import { localDateParam, parseQuery } from "./query.js";

const isDate = (value: string | undefined): value is string => Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value));
const MAX_DAYS = 370;

// While alcohol tracking is off, its figures stay stored but never leave the server through these routes.
const withoutAlcohol = <T extends { totals: NutrientValues; incomplete: string[] }>(sum: T): T => ({ ...sum, totals: { ...sum.totals, alcoholG: null }, incomplete: sum.incomplete.filter((key) => key !== "alcoholG") });
const mealWithoutAlcohol = (meal: Meal): Meal => ({
  ...withoutAlcohol(meal),
  items: meal.items.map((item) => {
    const { alcoholG: _hidden, ...nutrientSources } = item.nutrientSources ?? {};
    return { ...item, nutrients: { ...item.nutrients, alcoholG: null }, nutrientSources: item.nutrientSources ? nutrientSources : null };
  }),
});
const goalsWithoutAlcohol = <T extends NutritionGoals | null>(goals: T): T => (goals ? { ...goals, alcoholG: null } : goals);
const dayWithoutAlcohol = (day: NutritionDay): NutritionDay => ({ ...withoutAlcohol(day), goals: goalsWithoutAlcohol(day.goals) });

/** Longest range of the meal plan view, inclusive. */
export const PLAN_MAX_DAYS = 31;
const planQuery = z
  .object({ from: localDateParam.optional(), to: localDateParam.optional() })
  .refine((range) => !range.from || !range.to || range.from <= range.to, { path: ["from"], message: "from must not be after to" })
  .refine((range) => !range.from || !range.to || addDays(range.from, PLAN_MAX_DAYS - 1) >= range.to, { path: ["to"], message: `at most ${PLAN_MAX_DAYS} days` });

const presentPlanned = (meal: PlannedMeal, alcohol: boolean) => {
  const sum = alcohol ? meal : withoutAlcohol(meal);
  return {
    id: meal.id, date: meal.plannedDate, time: meal.plannedTime, mealType: meal.mealType, name: meal.name, note: meal.note, state: meal.state, itemised: meal.itemised,
    totals: sum.totals, incomplete: sum.incomplete, items: meal.items.map((item) => ({ name: item.name, quantity: item.quantity, unit: item.unit })),
  };
};
const presentPlanDay = (day: MealPlanDay, alcohol: boolean) => ({
  date: day.date,
  meals: day.meals.map((meal) => presentPlanned(meal, alcohol)),
  projection: day.projection ? { ...(alcohol ? day.projection.day : dayWithoutAlcohol(day.projection.day)), lines: day.projection.lines } : null,
});

/**
 * Read-only nutrition data for the dashboard. There are deliberately no write
 * routes: meals, water and goals change only through the assistant's MCP tools.
 */
export function nutritionRoutes(db: Db) {
  const settingsFor = async (userId: string) => {
    const profile = await readProfile(db, userId);
    return { today: localDateInZone(new Date(), profile.timeZone), alcohol: { tracking: profile.alcoholTracking, unit: profile.alcoholUnit } };
  };

  return new Hono<AppEnv>()
    .get("/planned", async (c) => {
      const query = parseQuery(c, planQuery);
      if (!query.ok) return query.response;
      const userId = c.get("user").id;
      const { today, alcohol } = await settingsFor(userId);
      const from = query.data.from ?? today;
      const to = query.data.to ?? addDays(from, 6);
      if (to < from || addDays(from, PLAN_MAX_DAYS - 1) < to) return c.json({ error: "invalid_query", issues: [{ path: "to", message: `at most ${PLAN_MAX_DAYS} days from from, and not before it` }] }, 400);
      const [days, recent] = await Promise.all([
        getMealPlanDays(db, userId, from, to, today, { alcohol: alcohol.tracking }),
        listPlannedMeals(db, userId, addDays(today, -7), addDays(today, -1), today),
      ]);
      const missed = recent.filter((meal) => meal.state === "missed" && (meal.plannedDate < from || meal.plannedDate > to));
      return c.json({ from, to, today, alcohol, days: days.map((day) => presentPlanDay(day, alcohol.tracking)), missed: missed.map((meal) => presentPlanned(meal, alcohol.tracking)) });
    })
    .get("/day", async (c) => {
      const userId = c.get("user").id;
      const { today, alcohol } = await settingsFor(userId);
      const requested = c.req.query("date");
      const [latest] = await db
        .select({ date: events.localDate })
        .from(events)
        .where(and(eq(events.userId, userId), inArray(events.category, ["meal", "hydration"]), isNull(events.deletedAt)))
        .orderBy(desc(events.localDate))
        .limit(1);
      const date = isDate(requested) ? requested : today;
      const [allMeals, water, days, progress] = await Promise.all([
        listMeals(db, userId, date, date), listWater(db, userId, date, date), getNutritionDays(db, userId, date, date), getGoalProgress(db, userId, date, { alcohol: alcohol.tracking }),
      ]);
      const meals = (alcohol.tracking ? allMeals : allMeals.map(mealWithoutAlcohol)).map((meal) => ({ ...meal, sources: mealSources(meal.items) }));
      const day = days[0] ? (alcohol.tracking ? days[0] : dayWithoutAlcohol(days[0])) : null;
      const goals = alcohol.tracking ? progress.goals : goalsWithoutAlcohol(progress.goals);
      return c.json({ date, today, latestEntryDate: latest?.date ?? null, alcohol, meals, water, day, goals, progress: progress.lines, weight: progress.weight, activeEnergy: progress.activeEnergy, netEnergyKcal: progress.netEnergyKcal });
    })
    .get("/days", async (c) => {
      const userId = c.get("user").id;
      const { today, alcohol } = await settingsFor(userId);
      const to = isDate(c.req.query("to")) ? c.req.query("to")! : today;
      const earliest = addDays(to, -MAX_DAYS + 1);
      const asked = isDate(c.req.query("from")) ? c.req.query("from")! : addDays(to, -27);
      const from = asked < earliest ? earliest : asked > to ? to : asked;
      const days = await getNutritionDays(db, userId, from, to);
      return c.json({ from, to, today, alcohol, days: alcohol.tracking ? days : days.map(dayWithoutAlcohol) });
    });
}

/** Every nutrition table for the account export, deleted entries included (they are still stored). */
export async function nutritionExport(db: Db, userId: string): Promise<Record<string, unknown>> {
  const items = await db.select().from(mealItems).where(eq(mealItems.userId, userId)).orderBy(asc(mealItems.position));
  const tail = items.length
    ? await db.select({ row: mealItemNutrients }).from(mealItemNutrients).innerJoin(mealItems, eq(mealItems.id, mealItemNutrients.mealItemId)).where(eq(mealItems.userId, userId))
    : [];
  const tailByItem = new Map<string, Record<string, number>>();
  for (const { row } of tail) tailByItem.set(row.mealItemId, { ...tailByItem.get(row.mealItemId), [row.nutrient]: row.amount });
  const itemsByMeal = new Map<string, unknown[]>();
  for (const { userId: _owner, eventId, ...item } of items) {
    itemsByMeal.set(eventId, [...(itemsByMeal.get(eventId) ?? []), { ...item, otherNutrients: tailByItem.get(item.id) ?? {} }]);
  }
  const meals = await db
    .select({ event: events, details: mealDetails })
    .from(events)
    .innerJoin(mealDetails, eq(mealDetails.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "meal")))
    .orderBy(asc(events.startAt));
  const water = await db
    .select({ event: events, details: hydrationDetails })
    .from(events)
    .innerJoin(hydrationDetails, eq(hydrationDetails.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "hydration")))
    .orderBy(asc(events.startAt));
  const own = <T extends { userId: string }>(rows: T[]) => rows.map(({ userId: _owner, ...row }) => row);
  return {
    meals: meals.map(({ event: { userId: _owner, ...event }, details: { eventId: _eventId, ...details } }) => ({ ...event, ...details, items: itemsByMeal.get(event.id) ?? [] })),
    water: water.map(({ event: { userId: _owner, ...event }, details: { eventId: _eventId, ...details } }) => ({ ...event, ...details })),
    customFoods: own(await db.select().from(userFoods).where(eq(userFoods.userId, userId)).orderBy(asc(userFoods.createdAt))),
    savedMeals: own(await db.select().from(savedMeals).where(eq(savedMeals.userId, userId)).orderBy(asc(savedMeals.createdAt))),
    plannedMeals: own(await db.select().from(plannedMeals).where(eq(plannedMeals.userId, userId)).orderBy(asc(plannedMeals.plannedDate), asc(plannedMeals.createdAt))),
    nutritionGoals: own(await db.select().from(nutritionGoals).where(eq(nutritionGoals.userId, userId)).orderBy(asc(nutritionGoals.effectiveFrom))),
    mealImports: await mealImportsExport(db, userId),
    nutritionNote: "Nutrient figures are estimates. Each item's nutrientSources says where every figure came from (label, open_food_facts, usda, user_food, user, estimate, saved_meal, or import_<app> for a diary imported from another app). Alcohol figures are included whether or not alcohol tracking is switched on in the profile. Items with foodSource \"open_food_facts\" use data from Open Food Facts (openfoodfacts.org), available under the Open Database License.",
  };
}
