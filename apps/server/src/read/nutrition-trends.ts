import {
  DAILY_GOALS, type DailyGoalKey, type DayValue, ENERGY_ZONE_FLOOR, type HeadlineNutrient, INSIGHT_METRICS, type InsightMetric, MEAL_TYPES, type MealPattern, type MealPatterns, type MealType, type MetricTrend,
  type NutritionTrends, PERIOD_COUNTS, type PatternGroup, type PatternKind, type PeriodAverages, type PeriodRow, TREND_WINDOWS, type TrendGrouping, type WindowStats, isSparseNutrient, judgeGoal,
} from "@dynadash/shared";
import { and, asc, eq, gte, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { events, mealDetails, mealItems } from "../db/schema/index.js";
import { addDays } from "../ingest/time.js";
import { weekStart } from "../metrics/weight-trend.js";
import { countedActiveEnergy } from "./body.js";
import { type NutritionDay, type NutritionGoals, getGoalHistory, getNutritionDays, goalsOn } from "./nutrition.js";

/**
 * Nutrition analytics over many days: trailing 7/14/30-day figures, averages per
 * calendar week, month, quarter or year, and meal patterns. The functions named
 * compute* are pure; the get* functions load what they need and call them.
 *
 * The rules, each chosen for Dynadash (missing is not zero):
 * - A day counts for a nutrient only when it has meals and the nutrient's total is
 *   whole: days with nothing logged, days where the nutrient was not recorded and
 *   days where only some items carry it are left out, and every average says how many
 *   days it rests on. Caffeine, alcohol and trans fat are given only on the foods that
 *   have them, so once one is recorded anywhere in the window, a day with meals and
 *   no figure counts as none.
 * - Water counts on the days water was logged, with or without meals.
 * - A day that is still running is never averaged: when the window ends today, the
 *   figures stop at yesterday and today is reported beside them.
 * - Every day is judged against the goals in force on that day, with exercise energy
 *   counted against intake taken off before the energy budget is judged, exactly as
 *   get_goal_progress does for one day.
 * - Everything describes the log. Nothing here ranks days as good or bad.
 */

export type CountedEnergy = ReadonlyMap<string, { countedKcal: number }>;

const UNIT = new Map(INSIGHT_METRICS.map((metric) => [metric.key, metric.unit]));
const GOAL = new Map(DAILY_GOALS.map((goal) => [goal.key as string, goal]));

/** Energy, water and milligram figures as whole numbers, grams to one decimal. */
export const roundFor = (key: InsightMetric, value: number): number => (UNIT.get(key) === "g" ? Number(value.toFixed(1)) : Math.round(value));
export const insightMetrics = (alcohol: boolean) => INSIGHT_METRICS.filter((metric) => alcohol || metric.key !== "alcoholG");

export function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) dates.push(date);
  return dates;
}

export const mean = (values: readonly number[]): number | null => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
/** Sample standard deviation; null with fewer than two values. */
export function stdDev(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const centre = mean(values)!;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - centre) ** 2, 0) / (values.length - 1));
}

/** The sparse nutrients that some day with meals in `days` has a figure for. */
export function sparseRecorded(days: Iterable<NutritionDay | undefined>): Set<InsightMetric> {
  const seen = new Set<InsightMetric>();
  for (const day of days) {
    if (!day || day.meals === 0) continue;
    for (const key of ["transFatG", "caffeineMg", "alcoholG"] as const) if (day.totals[key] !== null) seen.add(key);
  }
  return seen;
}

/** A day's figure for a nutrient when the day counts for it, else null. See the rules at the top. */
export function dayValue(day: NutritionDay | undefined, key: InsightMetric, sparse: ReadonlySet<InsightMetric>): number | null {
  if (!day) return null;
  if (key === "waterMl") return day.waterMl;
  if (day.meals === 0) return null;
  const total = day.totals[key];
  if (isSparseNutrient(key)) return sparse.has(key) ? (total ?? 0) : null;
  return total === null || day.incomplete.includes(key) ? null : total;
}

/** The goal for a nutrient within a set of goals, when it is one that can be judged (a target of 0 is none; a limit of 0 is real). */
export function goalFor(goals: NutritionGoals | null, key: InsightMetric): number | null {
  const goal = GOAL.get(key);
  return goal && goals ? (judgeGoal(goal, goals[goal.key], null, false)?.goal ?? null) : null;
}

export type Landing = "met" | "over" | "short";

/**
 * Where a day's figure landed against its goal: a target is met or short, a limit is
 * met or over, and energy is over the budget, within its zone or short of the zone.
 * Null when no goal applies.
 */
export function landing(key: InsightMetric, goals: NutritionGoals | null, value: number, countedKcal = 0): Landing | null {
  const goal = GOAL.get(key);
  if (!goal || !goals) return null;
  const judged = key === "energyKcal" ? value - countedKcal : value;
  const line = judgeGoal(goal, goals[goal.key], judged, false);
  if (!line) return null;
  if (line.status === "over") return "over";
  if (goal.kind === "target") return line.status === "reached" ? "met" : "short";
  if (goal.kind === "budget") return judged >= ENERGY_ZONE_FLOOR * line.goal ? "met" : "short";
  return "met";
}

interface Point {
  date: string;
  value: number | null;
  landing: Landing | null;
}

function windowStats(key: InsightMetric, days: (typeof TREND_WINDOWS)[number], points: Point[]): WindowStats {
  const counted = points.filter((point): point is Point & { value: number } => point.value !== null);
  const values = counted.map((point) => point.value);
  const average = mean(values);
  const deviation = stdDev(values);
  const judged = counted.filter((point) => point.landing !== null);
  const kind = GOAL.get(key)?.kind;
  return {
    days,
    average: average === null ? null : roundFor(key, average),
    daysCounted: values.length,
    stdDev: deviation === null ? null : roundFor(key, deviation),
    ...(judged.length
      ? { daysJudged: judged.length, daysMet: judged.filter((point) => point.landing === "met").length, ...(kind === "target" ? {} : { daysOver: judged.filter((point) => point.landing === "over").length }) }
      : {}),
  };
}

export interface TrendsInput {
  /** Every day with something logged from `lookbackFrom` to `to`; other days may be present and are ignored. */
  days: NutritionDay[];
  /** Goal history, newest first. */
  history: NutritionGoals[];
  counted: CountedEnergy;
  to: string;
  today: string;
  /** First date `days` was loaded from: how far back the logging streak can see. */
  lookbackFrom: string;
  alcohol: boolean;
  includeSeries: boolean;
}

/** The last day whose figures are final: yesterday when the window ends today. */
export const completeDay = (to: string, today: string) => (to >= today ? addDays(today, -1) : to);

export function computeTrends(input: TrendsInput): NutritionTrends {
  const { to, today, history, counted } = input;
  const complete = completeDay(to, today);
  const byDate = new Map(input.days.map((day) => [day.date, day]));
  const longest = TREND_WINDOWS.at(-1)!;
  const dates = datesBetween(addDays(complete, -(longest - 1)), complete);
  const sparse = sparseRecorded(dates.map((date) => byDate.get(date)));
  const goalsAt = new Map(dates.map((date) => [date, goalsOn(history, date)]));
  const lastGoals = goalsAt.get(complete) ?? null;

  const metrics: MetricTrend[] = [];
  const series: NonNullable<NutritionTrends["series"]> = { dates, meals: dates.map((date) => byDate.get(date)?.meals ?? 0), values: {} };
  let energyJudgedNet = false;
  let energyPoints: Point[] = [];
  for (const { key, unit } of insightMetrics(input.alcohol)) {
    const points: Point[] = dates.map((date) => {
      const value = dayValue(byDate.get(date), key, sparse);
      const countedKcal = key === "energyKcal" ? (counted.get(date)?.countedKcal ?? 0) : 0;
      const landed = value === null ? null : landing(key, goalsAt.get(date) ?? null, value, countedKcal);
      if (landed !== null && countedKcal > 0) energyJudgedNet = true;
      return { date, value, landing: landed };
    });
    if (key === "energyKcal") energyPoints = points;
    const goal = goalFor(lastGoals, key);
    const withValue = points.filter((point): point is Point & { value: number } => point.value !== null);
    if (withValue.length === 0 && goal === null) continue;
    const goalsSeen = new Set(dates.map((date) => goalFor(goalsAt.get(date) ?? null, key)));
    let metStreakDays = 0;
    for (let index = points.length - 1; index >= 0 && points[index]!.landing === "met"; index--) metStreakDays++;
    const pick = (better: (a: number, b: number) => boolean): DayValue | null =>
      withValue.length ? withValue.reduce((best, point) => (better(point.value, best.value) ? point : best)) : null;
    const extreme = (point: DayValue | null) => (point ? { date: point.date, value: roundFor(key, point.value) } : null);
    metrics.push({
      key,
      unit,
      kind: goal === null ? null : GOAL.get(key)!.kind,
      goal,
      ...(goalsSeen.size > 1 ? { goalChanged: true as const } : {}),
      windows: TREND_WINDOWS.map((days) => windowStats(key, days, points.slice(-days))),
      highest: extreme(pick((a, b) => a > b)),
      lowest: extreme(pick((a, b) => a < b)),
      ...(goal === null ? {} : { metStreakDays }),
    });
    series.values[key] = points.map((point) => (point.value === null ? null : roundFor(key, point.value)));
  }
  const energyGoals = dates.map((date) => goalFor(goalsAt.get(date) ?? null, "energyKcal"));
  if (energyGoals.some((goal) => goal !== null)) series.energyGoal = energyGoals;

  // Distance from the energy budget, on intake after counted exercise energy, as the budget is judged everywhere.
  const distances = energyPoints.flatMap((point, index) => {
    const goal = energyGoals[index];
    if (point.value === null || goal === null || goal === undefined) return [];
    return [{ date: point.date, value: roundFor("energyKcal", point.value), goal, distance: Math.abs(point.value - (counted.get(point.date)?.countedKcal ?? 0) - goal) }];
  });
  const byDistance = [...distances].sort((a, b) => a.distance - b.distance || a.date.localeCompare(b.date));
  const strip = ({ distance: _distance, ...day }: (typeof distances)[number]) => day;

  // Logging streaks: days in a row with at least one meal.
  const hasMeal = (date: string) => (byDate.get(date)?.meals ?? 0) > 0;
  const streakEnd = to >= today && hasMeal(today) ? today : complete;
  let currentStreakDays = 0;
  for (let date = streakEnd; date >= input.lookbackFrom && hasMeal(date); date = addDays(date, -1)) currentStreakDays++;
  let longestStreakDays = 0;
  let run = 0;
  for (const date of datesBetween(input.lookbackFrom, streakEnd)) {
    run = hasMeal(date) ? run + 1 : 0;
    longestStreakDays = Math.max(longestStreakDays, run);
  }

  const now = to >= today ? byDate.get(today) : undefined;
  const todaySoFar = now
    ? {
        meals: now.meals,
        ...Object.fromEntries(insightMetrics(input.alcohol).flatMap(({ key }) => {
          const value = key === "waterMl" ? now.waterMl : now.totals[key];
          return value === null ? [] : [[key, roundFor(key, value)]];
        })),
      }
    : null;

  return {
    to,
    today,
    completeThrough: complete,
    todaySoFar,
    windows: TREND_WINDOWS.map((days) => {
      const slice = dates.slice(-days);
      return { days, from: slice[0]!, to: complete, daysWithMeals: slice.filter(hasMeal).length, daysWithWater: slice.filter((date) => byDate.get(date)?.waterMl != null).length };
    }),
    logging: { currentStreakDays, longestStreakDays, lookbackDays: datesBetween(input.lookbackFrom, streakEnd).length },
    metrics,
    energyDays: byDistance.length >= 2 ? { closestToGoal: strip(byDistance[0]!), furthestFromGoal: strip(byDistance.at(-1)!) } : null,
    energyJudgedNet,
    ...(input.includeSeries ? { series } : {}),
  };
}

/* ---------- calendar periods ---------- */

const pad = (value: number) => String(value).padStart(2, "0");
const lastOfMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** The key of the period a local date falls in: the week's Monday, YYYY-MM, YYYY-Qn or YYYY. Weeks run Monday to Sunday (ISO 8601). */
export function periodKey(date: string, groupBy: TrendGrouping): string {
  const year = date.slice(0, 4);
  const month = Number(date.slice(5, 7));
  if (groupBy === "week") return weekStart(date);
  if (groupBy === "month") return date.slice(0, 7);
  if (groupBy === "quarter") return `${year}-Q${Math.ceil(month / 3)}`;
  return year;
}

/** First and last local date of a period. */
export function periodBounds(key: string, groupBy: TrendGrouping): { from: string; to: string } {
  if (groupBy === "week") return { from: key, to: addDays(key, 6) };
  const year = Number(key.slice(0, 4));
  if (groupBy === "month") {
    const month = Number(key.slice(5, 7));
    return { from: `${key}-01`, to: `${key}-${pad(lastOfMonth(year, month))}` };
  }
  if (groupBy === "quarter") {
    const last = Number(key.slice(6)) * 3;
    return { from: `${year}-${pad(last - 2)}-01`, to: `${year}-${pad(last)}-${pad(lastOfMonth(year, last))}` };
  }
  return { from: `${key}-01-01`, to: `${key}-12-31` };
}

/** The first day of the earliest of `count` periods ending with the one that holds `complete`. */
export function periodSpanStart(complete: string, groupBy: TrendGrouping, count: number): string {
  let from = periodBounds(periodKey(complete, groupBy), groupBy).from;
  for (let step = 1; step < count; step++) from = periodBounds(periodKey(addDays(from, -1), groupBy), groupBy).from;
  return from;
}

export interface PeriodsInput {
  days: NutritionDay[];
  history: NutritionGoals[];
  counted: CountedEnergy;
  to: string;
  today: string;
  groupBy: TrendGrouping;
  count: number;
  /** The first local date with a meal, ever; null when no meal was ever logged. */
  firstMealDate: string | null;
  alcohol: boolean;
}

const BASE_PERIOD_METRICS: InsightMetric[] = ["energyKcal", "proteinG", "carbsG", "fatG"];

export function computePeriods(input: PeriodsInput): PeriodAverages {
  const { groupBy, history, counted } = input;
  const complete = completeDay(input.to, input.today);
  const byDate = new Map(input.days.map((day) => [day.date, day]));
  const all = insightMetrics(input.alcohol).map((metric) => metric.key);
  const goalKeys = DAILY_GOALS.map((goal) => goal.key).filter((key) => input.alcohol || key !== "alcoholG");
  const rows: PeriodRow[] = [];
  const withGoal = new Set<InsightMetric>();

  let key = periodKey(complete, groupBy);
  for (let step = 0; step < input.count && input.firstMealDate !== null && input.firstMealDate <= complete; step++) {
    const bounds = periodBounds(key, groupBy);
    // Periods before the first meal ever logged say nothing; an empty period after it is a gap worth showing.
    if (bounds.to < input.firstMealDate) break;
    const dates = datesBetween(bounds.from, bounds.to < complete ? bounds.to : complete);
    const sparse = sparseRecorded(dates.map((date) => byDate.get(date)));
    const sums = new Map<InsightMetric, number[]>();
    const judged: PeriodRow["judged"] = {};
    const goalSets = new Set<string>();
    let daysWithMeals = 0;
    let daysAllMet = 0;
    let underHalf = 0;
    let anyGoal = false;
    let anyBudget = false;
    for (const date of dates) {
      const day = byDate.get(date);
      const goals = goalsOn(history, date);
      const inForce = goalKeys.flatMap((goalKey) => (goalFor(goals, goalKey) === null ? [] : [`${goalKey}=${goalFor(goals, goalKey)}`]));
      goalSets.add(inForce.join(","));
      if (inForce.length) anyGoal = true;
      const budget = goalFor(goals, "energyKcal");
      if (budget !== null) anyBudget = true;
      const hasMeals = (day?.meals ?? 0) > 0;
      if (hasMeals) daysWithMeals++;
      let judgedToday = 0;
      let metToday = 0;
      for (const metric of all) {
        const value = dayValue(day, metric, sparse);
        if (value === null) continue;
        sums.set(metric, [...(sums.get(metric) ?? []), value]);
        const countedKcal = metric === "energyKcal" ? (counted.get(date)?.countedKcal ?? 0) : 0;
        const landed = landing(metric, goals, value, countedKcal);
        if (landed === null) continue;
        withGoal.add(metric);
        const entry = (judged[metric as DailyGoalKey] ??= { days: 0, met: 0, ...(GOAL.get(metric)!.kind === "target" ? {} : { over: 0 }) });
        entry.days++;
        if (landed === "met") entry.met++;
        if (landed === "over" && entry.over !== undefined) entry.over++;
        if (metric === "energyKcal" && budget !== null && value - countedKcal < budget / 2) underHalf++;
        // Water is judged on its own days; "every goal met" is about days with meals.
        if (hasMeals) {
          judgedToday++;
          if (landed === "met") metToday++;
        }
      }
      if (hasMeals && judgedToday > 0 && metToday === judgedToday) daysAllMet++;
    }
    const lastGoals = goalsOn(history, dates.at(-1)!);
    const goals = Object.fromEntries(goalKeys.flatMap((goalKey) => (goalFor(lastGoals, goalKey) === null ? [] : [[goalKey, goalFor(lastGoals, goalKey)!]]))) as Partial<Record<DailyGoalKey, number>>;
    for (const goalKey of Object.keys(goals)) withGoal.add(goalKey as InsightMetric);
    rows.push({
      key,
      from: bounds.from,
      to: bounds.to,
      calendarDays: dates.length,
      partial: bounds.to > complete,
      daysWithMeals,
      average: Object.fromEntries([...sums].map(([metric, values]) => [metric, roundFor(metric, mean(values)!)])),
      daysCounted: Object.fromEntries([...sums].map(([metric, values]) => [metric, values.length])),
      goals: Object.keys(goals).length ? goals : null,
      goalsChanged: goalSets.size > 1,
      judged,
      daysAllMet: anyGoal ? daysAllMet : null,
      daysUnderHalfEnergyGoal: anyBudget ? underHalf : null,
    });
    key = periodKey(addDays(bounds.from, -1), groupBy);
  }

  // Keep the rows small: energy and the three macronutrients, and whatever else has a goal.
  const metrics = all.filter((metric) => BASE_PERIOD_METRICS.includes(metric) || withGoal.has(metric));
  const keep = <T>(values: Partial<Record<string, T>>) => Object.fromEntries(Object.entries(values).filter(([metric]) => metrics.includes(metric as InsightMetric)));
  return { groupBy, metrics, rows: rows.map((row) => ({ ...row, average: keep(row.average), daysCounted: keep(row.daysCounted) })) };
}

/* ---------- meal patterns ---------- */

/** One meal as the patterns need it. */
export interface MealRow {
  id: string;
  date: string;
  /** Minutes after local midnight, by the meal's own UTC offset. */
  minutes: number;
  mealType: MealType;
  energyKcal: number | null;
}

/** Days with meals needed before any pattern is worked out, and days needed on each side of a comparison. */
export const PATTERN_MIN_DAYS = 7;
export const PATTERN_MIN_GROUP_DAYS = 3;
export const OUTLIER_MIN_DAYS = 10;
/** A dinner logged from this local hour, or before 04:00, counts as late. */
export const LATE_DINNER_HOUR = 20;
/** A lunch counts as large from this multiple of the user's own median lunch. */
export const LARGE_LUNCH_FACTOR = 1.25;

export const clock = (minutes: number) => `${pad(Math.floor(minutes / 60) % 24)}:${pad(Math.round(minutes) % 60)}`;
/** The middle value; of an even number of values, the lower of the two in the middle, so it is one that occurred. */
export const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)]!;

export function computeMealPatterns(input: { days: NutritionDay[]; meals: MealRow[]; from: string; to: string }): MealPatterns {
  const { from, to } = input;
  const logged = input.days.filter((day) => day.date >= from && day.date <= to && day.meals > 0);
  const meals = input.meals.filter((meal) => meal.date >= from && meal.date <= to);
  const mealsOn = new Map<string, MealRow[]>();
  for (const meal of meals) mealsOn.set(meal.date, [...(mealsOn.get(meal.date) ?? []), meal]);
  const withEnergy = logged.filter((day) => day.totals.energyKcal !== null);
  const enough = logged.length >= PATTERN_MIN_DAYS;

  const group = (name: string, days: NutritionDay[], ok: boolean): PatternGroup => {
    const protein = days.flatMap((day) => (day.totals.proteinG === null || day.incomplete.includes("proteinG" as HeadlineNutrient) ? [] : [day.totals.proteinG]));
    return {
      group: name,
      days: days.length,
      energyKcal: ok && days.length ? Math.round(mean(days.map((day) => day.totals.energyKcal!))!) : null,
      proteinG: ok && protein.length ? Number(mean(protein)!.toFixed(1)) : null,
      proteinDays: ok ? protein.length : 0,
    };
  };
  const compare = (pattern: PatternKind, names: [string, string], first: NutritionDay[], second: NutritionDay[], threshold?: MealPattern["threshold"]): MealPattern => {
    const ok = enough && first.length >= PATTERN_MIN_GROUP_DAYS && second.length >= PATTERN_MIN_GROUP_DAYS;
    const groups: [PatternGroup, PatternGroup] = [group(names[0], first, ok), group(names[1], second, ok)];
    return {
      pattern,
      status: ok ? "ok" : "not_enough_data",
      minDaysPerGroup: PATTERN_MIN_GROUP_DAYS,
      groups,
      ...(ok ? { energyDifferenceKcal: groups[0].energyKcal! - groups[1].energyKcal! } : {}),
      ...(threshold ? { threshold } : {}),
    };
  };
  const has = (day: NutritionDay, test: (meal: MealRow) => boolean) => (mealsOn.get(day.date) ?? []).some(test);
  const split = (days: NutritionDay[], test: (day: NutritionDay) => boolean): [NutritionDay[], NutritionDay[]] => [days.filter(test), days.filter((day) => !test(day))];

  const [withBreakfast, withoutBreakfast] = split(withEnergy, (day) => has(day, (meal) => meal.mealType === "breakfast"));

  const lunchEnergy = (day: NutritionDay) => (mealsOn.get(day.date) ?? []).filter((meal) => meal.mealType === "lunch").reduce((sum, meal) => sum + (meal.energyKcal ?? 0), 0);
  const lunchDays = withEnergy.filter((day) => lunchEnergy(day) > 0);
  const largeFrom = lunchDays.length ? Math.round(median(lunchDays.map(lunchEnergy)) * LARGE_LUNCH_FACTOR) : null;
  const [largeLunch, otherLunch] = split(lunchDays, (day) => largeFrom !== null && lunchEnergy(day) >= largeFrom);

  const isLate = (meal: MealRow) => meal.mealType === "dinner" && (meal.minutes >= LATE_DINNER_HOUR * 60 || meal.minutes < 4 * 60);
  const dinnerDays = withEnergy.filter((day) => has(day, (meal) => meal.mealType === "dinner"));
  const [lateDinner, earlierDinner] = split(dinnerDays, (day) => has(day, isLate));

  // Monday = 1 … Sunday = 7, from the local date.
  const weekday = (date: string) => ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const [weekend, weekdays] = split(withEnergy, (day) => weekday(day.date) >= 6);

  const energies = withEnergy.map((day) => day.totals.energyKcal!);
  const centre = mean(energies);
  const spread = stdDev(energies);
  const outliersOk = withEnergy.length >= OUTLIER_MIN_DAYS && spread !== null && spread > 0;
  const outlierDays = outliersOk
    ? withEnergy
        .filter((day) => Math.abs(day.totals.energyKcal! - centre!) > 2 * spread)
        .sort((a, b) => Math.abs(b.totals.energyKcal! - centre!) - Math.abs(a.totals.energyKcal! - centre!))
        .slice(0, 5)
        .map((day) => ({ date: day.date, value: Math.round(day.totals.energyKcal!), differenceKcal: Math.round(day.totals.energyKcal! - centre!) }))
    : [];

  return {
    from,
    to,
    calendarDays: datesBetween(from, to).length,
    daysWithMeals: logged.length,
    minDaysWithMeals: PATTERN_MIN_DAYS,
    mealTypes: MEAL_TYPES.flatMap((mealType) => {
      const ofType = meals.filter((meal) => meal.mealType === mealType);
      return ofType.length ? [{ mealType, days: new Set(ofType.map((meal) => meal.date)).size, meals: ofType.length, medianTime: clock(median(ofType.map((meal) => meal.minutes))) }] : [];
    }),
    weekdays: [1, 2, 3, 4, 5, 6, 7].map((number) => {
      const days = withEnergy.filter((day) => weekday(day.date) === number);
      return { weekday: number, days: days.length, energyKcal: days.length ? Math.round(mean(days.map((day) => day.totals.energyKcal!))!) : null };
    }),
    patterns: [
      compare("breakfast", ["with", "without"], withBreakfast, withoutBreakfast),
      compare("large_lunch", ["large", "other"], largeLunch, otherLunch, largeFrom === null ? undefined : { energyKcal: largeFrom }),
      compare("late_dinner", ["late", "earlier"], lateDinner, earlierDinner, { fromHour: LATE_DINNER_HOUR }),
      compare("weekend", ["weekend", "weekday"], weekend, weekdays),
    ],
    outliers: {
      status: outliersOk ? "ok" : "not_enough_data",
      minDaysWithMeals: OUTLIER_MIN_DAYS,
      meanKcal: outliersOk ? Math.round(centre!) : null,
      stdDevKcal: outliersOk ? Math.round(spread) : null,
      days: outlierDays,
    },
  };
}

/* ---------- loading ---------- */

/** How far back the logging streak looks. */
export const STREAK_LOOKBACK_DAYS = 365;

/** Every meal on local dates `from`..`to` with its kind, local time and energy, earliest first. */
export async function listMealRows(db: Db, userId: string, from: string, to: string): Promise<MealRow[]> {
  const rows = await db
    .select({
      id: events.id, date: events.localDate, at: events.startAt, offset: events.utcOffsetSeconds, mealType: mealDetails.mealType,
      energyKcal: sql<number | null>`sum(${mealItems.energyKcal})::float8`,
    })
    .from(events)
    .innerJoin(mealDetails, eq(mealDetails.eventId, events.id))
    .innerJoin(mealItems, eq(mealItems.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "meal"), isNull(events.deletedAt), gte(events.localDate, from), lte(events.localDate, to)))
    .groupBy(events.id, mealDetails.mealType)
    .orderBy(asc(events.startAt));
  return rows.map((row) => {
    const local = new Date(row.at.getTime() + (row.offset ?? 0) * 1000);
    return { id: row.id, date: row.date, minutes: local.getUTCHours() * 60 + local.getUTCMinutes(), mealType: row.mealType, energyKcal: row.energyKcal };
  });
}

/** The first local date on which the user has a meal; null when there is none. */
export async function firstMealDate(db: Db, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ date: sql<string | null>`min(${events.localDate})::text` })
    .from(events)
    .where(and(eq(events.userId, userId), eq(events.category, "meal"), isNull(events.deletedAt)));
  return row?.date ?? null;
}

export async function getNutritionTrends(
  db: Db,
  userId: string,
  options: { today: string; to?: string | undefined; alcohol: boolean; groupBy?: TrendGrouping | undefined; count?: number | undefined; includeSeries?: boolean | undefined },
): Promise<NutritionTrends> {
  const to = options.to ?? options.today;
  const complete = completeDay(to, options.today);
  const lookbackFrom = addDays(complete, -(STREAK_LOOKBACK_DAYS - 1));
  const count = options.groupBy ? Math.min(options.count ?? PERIOD_COUNTS[options.groupBy].default, PERIOD_COUNTS[options.groupBy].max) : 0;
  const spanFrom = options.groupBy ? periodSpanStart(complete, options.groupBy, count) : lookbackFrom;
  const from = spanFrom < lookbackFrom ? spanFrom : lookbackFrom;
  // Exercise energy is needed only where days are judged: the 30-day window and the grouped span.
  const judgedFrom = options.groupBy ? from : addDays(complete, -(TREND_WINDOWS.at(-1)! - 1));
  const [days, history, counted, first] = await Promise.all([
    getNutritionDays(db, userId, from, to),
    getGoalHistory(db, userId),
    countedActiveEnergy(db, userId, judgedFrom, complete),
    options.groupBy ? firstMealDate(db, userId) : Promise.resolve(null),
  ]);
  const trends = computeTrends({ days, history, counted, to, today: options.today, lookbackFrom, alcohol: options.alcohol, includeSeries: options.includeSeries ?? true });
  if (!options.groupBy) return trends;
  return { ...trends, periods: computePeriods({ days, history, counted, to, today: options.today, groupBy: options.groupBy, count, firstMealDate: first, alcohol: options.alcohol }) };
}

export async function getMealPatterns(db: Db, userId: string, options: { today: string; to?: string | undefined; days?: number | undefined }): Promise<MealPatterns> {
  const to = completeDay(options.to ?? options.today, options.today);
  const from = addDays(to, -((options.days ?? 30) - 1));
  const [days, meals] = await Promise.all([getNutritionDays(db, userId, from, to), listMealRows(db, userId, from, to)]);
  return computeMealPatterns({ days, meals, from, to });
}
