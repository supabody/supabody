import type { GoalStatus, MealType, NutrientValues } from "@supabody/shared";
import type { Db } from "../db/client.js";
import { addDays } from "../ingest/time.js";
import { countedActiveEnergy } from "./body.js";
import { type SavedMeal, getNutritionDays, listSavedMeals, listUserFoods } from "./nutrition.js";
import { judgeDay } from "./nutrition-progress.js";
import { groupVariations, mealLabel, queryTokens, searchMeals, searchSavedMeals } from "./nutrition-search.js";

/**
 * Reads for the web app's nutrition History page: a calendar of logged days, a
 * search over past meals and the library, and the library itself. Read-only.
 * With `alcohol: false` no alcohol figure leaves these functions, as everywhere else.
 */

const round = (value: number, digits = 1) => Number(value.toFixed(digits));
const localTime = (at: string, utcOffsetSeconds: number) => new Date(Date.parse(at) + utcOffsetSeconds * 1000).toISOString().slice(11, 16);
const shownNutrients = (nutrients: NutrientValues, alcohol: boolean): NutrientValues => (alcohol ? nutrients : { ...nutrients, alcoholG: null });

/* ---------- calendar ---------- */

/** How the day's goals came out, as plain counts. Nothing here ranks the day. */
export interface DayGoalCounts {
  /** Goals in force that day (the alcohol limit only while alcohol tracking is on). */
  set: number;
  /** Targets reached and limits kept. */
  met: number;
  /** Targets not reached and limits passed. */
  notMet: number;
  /** Goals whose figure was not recorded, or only on some items. */
  notJudged: number;
}

export interface CalendarDay {
  date: string;
  /** Meals logged; 0 on a day with none. */
  meals: number;
  /** Null when no meal was logged or none carried an energy figure. */
  energyKcal: number | null;
  /** True when some items have no energy figure, so energyKcal undercounts. */
  energyIncomplete: boolean;
  /** Null when no water was logged. */
  waterMl: number | null;
  /** The energy goal in force and how the day sits against it; null without such a goal or without meals. */
  energyGoal: { kcal: number; status: GoalStatus } | null;
  /** Null when no goals were in force or nothing was logged. */
  goals: DayGoalCounts | null;
}

const MET: ReadonlySet<GoalStatus> = new Set(["reached", "under", "near"]);
const NOT_MET: ReadonlySet<GoalStatus> = new Set(["to_go", "over"]);

/** One entry per local date from `from` to `to`. Days after `today` are listed empty. */
export async function getHistoryCalendar(db: Db, userId: string, options: { from: string; to: string; today: string; alcohol: boolean }): Promise<CalendarDay[]> {
  const last = options.to < options.today ? options.to : options.today;
  const [logged, active] = options.from <= last ? await Promise.all([getNutritionDays(db, userId, options.from, last), countedActiveEnergy(db, userId, options.from, last)]) : [[], new Map()];
  const byDate = new Map(logged.map((day) => [day.date, day]));
  const days: CalendarDay[] = [];
  for (let date = options.from; date <= options.to; date = addDays(date, 1)) {
    const day = byDate.get(date);
    if (!day) {
      days.push({ date, meals: 0, energyKcal: null, energyIncomplete: false, waterMl: null, energyGoal: null, goals: null });
      continue;
    }
    const lines = judgeDay(day, day.goals, { alcohol: options.alcohol, countedKcal: active.get(date)?.countedKcal });
    const energy = day.meals > 0 ? lines.find((line) => line.key === "energyKcal") : undefined;
    days.push({
      date,
      meals: day.meals,
      energyKcal: day.meals > 0 && day.totals.energyKcal !== null ? Math.round(day.totals.energyKcal) : null,
      energyIncomplete: day.incomplete.includes("energyKcal"),
      waterMl: day.waterMl,
      energyGoal: energy ? { kcal: energy.goal, status: energy.status } : null,
      goals: lines.length
        ? {
            set: lines.length,
            met: lines.filter((line) => MET.has(line.status)).length,
            notMet: lines.filter((line) => NOT_MET.has(line.status)).length,
            notJudged: lines.filter((line) => !MET.has(line.status) && !NOT_MET.has(line.status)).length,
          }
        : null,
    });
  }
  return days;
}

/* ---------- library ---------- */

type MacroValues = Pick<NutrientValues, "energyKcal" | "proteinG" | "carbsG" | "fatG">;
const macros = (nutrients: NutrientValues): MacroValues => ({
  energyKcal: nutrients.energyKcal === null ? null : Math.round(nutrients.energyKcal),
  proteinG: nutrients.proteinG === null ? null : round(nutrients.proteinG),
  carbsG: nutrients.carbsG === null ? null : round(nutrients.carbsG),
  fatG: nutrients.fatG === null ? null : round(nutrients.fatG),
});

function presentSavedMeal(meal: SavedMeal, alcohol: boolean) {
  return {
    id: meal.id,
    name: meal.name,
    mealType: meal.mealType as MealType | null,
    note: meal.note,
    itemised: meal.itemised,
    /** Figures of one serving. */
    perServing: shownNutrients(meal.totals, alcohol),
    /** Nutrients that some items lack, so the serving's figure undercounts. */
    incomplete: meal.incomplete.filter((key) => alcohol || key !== "alcoholG"),
    /** The portion of each food in one serving; empty for a meal saved as totals only. */
    items: meal.itemised ? meal.items.map((item) => ({ name: item.name, quantity: item.quantity, unit: item.unit, ...macros(item.nutrients) })) : [],
  };
}

/** Saved meals (by name) and the user's own foods (by name), each with the portion its figures are for. */
export async function getLibrary(db: Db, userId: string, options: { alcohol: boolean }) {
  const [saved, foods] = await Promise.all([listSavedMeals(db, userId), listUserFoods(db, userId)]);
  return {
    savedMeals: saved.map((meal) => presentSavedMeal(meal, options.alcohol)),
    foods: foods.map((food) => ({
      id: food.id,
      name: food.name,
      brand: food.brand,
      /** The portion the figures are for, e.g. 100 g or 1 bar. */
      servingQuantity: food.servingQuantity,
      servingUnit: food.servingUnit,
      nutrients: shownNutrients(food.nutrients, options.alcohol),
    })),
  };
}

/* ---------- search ---------- */

export const SEARCH_VARIATIONS_SHOWN = 10;

/**
 * Past meals, saved meals and own foods matching a query: every word must be in a
 * meal's title, its note, or the name of one of its items (see nutrition-search.ts).
 */
export async function searchHistory(db: Db, userId: string, options: { query: string; days: number; limit: number; today: string; alcohol: boolean }) {
  const tokens = queryTokens(options.query);
  const since = new Date(Date.parse(`${addDays(options.today, -options.days)}T00:00:00Z`));
  const has = (text: string | null) => text !== null && tokens.every((token) => text.toLowerCase().includes(token));
  const [meals, saved, foods] = await Promise.all([
    searchMeals(db, userId, [options.query], { since, limit: options.limit }),
    searchSavedMeals(db, userId, [options.query]),
    listUserFoods(db, userId),
  ]);
  return {
    query: options.query,
    days: options.days,
    /** True when the newest `limit` matches were returned and older ones may exist. */
    truncated: meals.length === options.limit,
    meals: meals.map((meal) => ({
      id: meal.id,
      date: meal.date,
      localTime: localTime(meal.at, meal.utcOffsetSeconds),
      label: mealLabel(meal) || null,
      mealType: meal.mealType,
      ...macros(meal.totals),
      /** Items whose name holds every word of the query; empty when the match was in the title or note, or when the items are the label already. */
      matchedItems: !meal.itemised || meal.name === null || has(meal.name) ? [] : meal.items.filter((item) => has(item.name)).map((item) => item.name),
    })),
    variations: groupVariations(meals)
      .slice(0, SEARCH_VARIATIONS_SHOWN)
      .map((variation) => ({ label: variation.label, count: variation.count, lastDate: variation.lastDate, typicalEnergyKcal: variation.typical.energyKcal ?? null })),
    savedMeals: saved.map((meal) => presentSavedMeal(meal, options.alcohol)),
    foods: foods
      .filter((food) => has(food.name) || has(food.brand))
      .map((food) => ({ id: food.id, name: food.name, brand: food.brand, servingQuantity: food.servingQuantity, servingUnit: food.servingUnit, nutrients: shownNutrients(food.nutrients, options.alcohol) })),
  };
}
