import { DAILY_GOALS, type GoalLine, HEADLINE_KEYS, type HeadlineNutrient, isSparseNutrient, judgeGoal } from "@supabody/shared";
import type { Db } from "../db/client.js";
import { addDays } from "../ingest/time.js";
import { countedActiveEnergy } from "./body.js";
import { getDailyMetrics } from "./health.js";
import { type NutrientTotals, type NutritionDay, type NutritionGoals, getGoalHistory, getNutritionDays, goalsOn } from "./nutrition.js";

/**
 * One day judged against the goals that applied on it: targets to reach, limits to
 * stay under, water, and the latest body weight against the target weight. Shared by
 * the assistant's get_goal_progress tool and the Nutrition page; analytics over many
 * days (trends, digests) can call judgeDay per day.
 */

export interface WeightProgress {
  /** The latest weight on or before the day, from any source; null when none is recorded. */
  latestKg: number | null;
  measuredOn: string | null;
  targetKg: number | null;
  /** target − latest: negative means above the target. Null unless both are known. */
  differenceKg: number | null;
}

export interface GoalProgress {
  date: string;
  meals: number;
  /** The goals in force on the day; null when none were set by then. */
  goals: NutritionGoals | null;
  /** One line per goal that is set, in display order. */
  lines: GoalLine[];
  weight: WeightProgress | null;
  /** Energy burned in exercise that day and the part counted against intake; null when there is no activity data. */
  activeEnergy: ActiveEnergy | null;
  /** Energy eaten minus the counted active energy; null when no meals are logged. */
  netEnergyKcal: number | null;
}

export interface ActiveEnergy {
  burnedKcal: number;
  countedKcal: number;
  creditPercent: number;
}

/** The day's figure for a goal. With meals logged, a sparse nutrient nobody recorded is none; anything else unrecorded stays unknown. */
function actualFor(key: (typeof DAILY_GOALS)[number]["key"], day: NutritionDay | null): number | null {
  if (key === "waterMl") return day?.waterMl ?? null;
  if (!day || day.meals === 0) return null;
  const value = day.totals[key as HeadlineNutrient];
  return value === null && isSparseNutrient(key as HeadlineNutrient) ? 0 : value;
}

/**
 * Judges a day's totals against a set of goals. `alcohol: false` leaves the alcohol limit out,
 * as everywhere else. `countedKcal` is exercise energy counted against intake: the energy
 * budget is then judged on intake minus that, while the budget itself stays as set.
 */
export function judgeDay(day: NutritionDay | null, goals: NutritionGoals | null, options: { alcohol: boolean; countedKcal?: number | undefined }): GoalLine[] {
  if (!goals) return [];
  return DAILY_GOALS.flatMap((goal) => {
    if (goal.key === "alcoholG" && !options.alcohol) return [];
    const incomplete = goal.key !== "waterMl" && (day?.incomplete.includes(goal.key as HeadlineNutrient) ?? false);
    const actual = actualFor(goal.key, day);
    const counted = goal.key === "energyKcal" && actual !== null ? (options.countedKcal ?? 0) : 0;
    const line = judgeGoal(goal, goals[goal.key], actual === null ? null : actual - counted, incomplete);
    if (!line) return [];
    return counted > 0 ? { ...line, actual, counted } : line;
  });
}

/**
 * A day as it would be if the planned meals were eaten too: the logged totals plus the planned
 * ones, with "missing is not zero" kept across both. A nutrient one side has and the other lacks
 * is incomplete (a lower bound), as within a single meal; sparse nutrients are given only where
 * a food has them, so their sum is never an undercount.
 */
export function projectDay(logged: NutritionDay | null, planned: NutrientTotals & { meals: number }, date: string, goals: NutritionGoals | null): NutritionDay {
  const loggedMeals = logged?.meals ?? 0;
  const totals = {} as NutritionDay["totals"];
  const incomplete = new Set<HeadlineNutrient>([...(loggedMeals ? logged!.incomplete : []), ...(planned.meals ? planned.incomplete : [])]);
  for (const key of HEADLINE_KEYS) {
    const sides = [loggedMeals ? logged!.totals[key] : undefined, planned.meals ? planned.totals[key] : undefined].filter((value) => value !== undefined);
    const known = sides.filter((value): value is number => value !== null);
    totals[key] = known.length ? Number(known.reduce((sum, value) => sum + value, 0).toFixed(1)) : null;
    if (known.length > 0 && known.length < sides.length && !isSparseNutrient(key)) incomplete.add(key);
  }
  return { date, meals: loggedMeals + planned.meals, waterMl: logged?.waterMl ?? null, goals, totals, incomplete: HEADLINE_KEYS.filter((key) => incomplete.has(key)) };
}

/** How far back a weight still counts as the user's latest. */
const WEIGHT_LOOKBACK_DAYS = 730;

export async function getGoalProgress(db: Db, userId: string, date: string, options: { alcohol: boolean }): Promise<GoalProgress> {
  const [days, history, weights, active] = await Promise.all([
    getNutritionDays(db, userId, date, date),
    getGoalHistory(db, userId),
    getDailyMetrics(db, userId, ["weight"], addDays(date, -WEIGHT_LOOKBACK_DAYS), date),
    countedActiveEnergy(db, userId, date, date),
  ]);
  const activeEnergy = active.get(date) ?? null;
  const day = days[0] ?? null;
  const goals = goalsOn(history, date);
  const latest = weights.weight?.at(-1) ?? null;
  const targetKg = goals?.targetWeightKg ?? null;
  const weight: WeightProgress | null =
    latest || targetKg !== null
      ? {
          latestKg: latest?.value ?? null,
          measuredOn: latest?.date ?? null,
          targetKg,
          differenceKg: latest && targetKg !== null ? Number((targetKg - latest.value).toFixed(1)) : null,
        }
      : null;
  const eaten = day && day.meals > 0 ? day.totals.energyKcal : null;
  return {
    date, meals: day?.meals ?? 0, goals, lines: judgeDay(day, goals, { ...options, countedKcal: activeEnergy?.countedKcal }), weight, activeEnergy,
    netEnergyKcal: eaten === null ? null : Number((eaten - (activeEnergy?.countedKcal ?? 0)).toFixed(1)),
  };
}

const mean = (values: number[]) => Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1));

/**
 * Average per day over the days that have meals. A day counts for a nutrient only when
 * its total is whole: days where the nutrient was not recorded, or recorded on only some
 * items, are left out rather than read as low. Caffeine, alcohol and trans fat are given
 * only where a food has them, so a day with meals and no figure counts as none.
 * `daysCounted` says how many days each average rests on.
 */
export function averageNutrients(days: NutritionDay[]): { daysWithMeals: number; average: Partial<Record<HeadlineNutrient, number>>; daysCounted: Partial<Record<HeadlineNutrient, number>> } {
  const logged = days.filter((day) => day.meals > 0);
  const average: Partial<Record<HeadlineNutrient, number>> = {};
  const daysCounted: Partial<Record<HeadlineNutrient, number>> = {};
  for (const key of HEADLINE_KEYS) {
    const values = isSparseNutrient(key)
      ? logged.some((day) => day.totals[key] !== null)
        ? logged.map((day) => day.totals[key] ?? 0)
        : []
      : logged.flatMap((day) => (day.totals[key] === null || day.incomplete.includes(key) ? [] : [day.totals[key]]));
    if (values.length === 0) continue;
    average[key] = mean(values);
    daysCounted[key] = values.length;
  }
  return { daysWithMeals: logged.length, average, daysCounted };
}
