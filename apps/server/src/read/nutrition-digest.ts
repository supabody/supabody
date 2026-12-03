import {
  DAILY_GOALS, type DigestDay, type DigestHighlight, type DigestPeriod, type DigestRow, type DigestTrend, type DigestWeight, type GoalLine, INSIGHT_METRICS, type InsightMetric, type MealType, type NutritionDigest,
  isSparseNutrient,
} from "@dynadash/shared";
import type { Db } from "../db/client.js";
import { addDays, localDateInZone, zoneOffsetSeconds } from "../ingest/time.js";
import { getActiveEnergy, getWeightTrend, presentWeightTrend } from "./body.js";
import { type Meal, type NutritionDay, type NutritionGoals, getGoalHistory, getNutritionDays, goalsOn, listMeals, listWater, sumNutrients } from "./nutrition.js";
import { judgeDay } from "./nutrition-progress.js";
import { mealLabel } from "./nutrition-search.js";
import { clock, datesBetween, dayValue, goalFor, insightMetrics, landing, mean, median, roundFor, sparseRecorded } from "./nutrition-trends.js";

/**
 * The digest of one period: yesterday, today so far, the last 7 days or the last 30
 * days (both ranges end yesterday). Each figure stands beside its goal and beside the
 * period before; water, weight, counted exercise energy, the period's meals or
 * logging habits, and up to three highlights complete it.
 *
 * It describes what was logged. It never proposes a food, an amount or a change, it
 * has no score and no verdict, and a highlight names a food only because the user
 * logged it in this very period. Day counting follows read/nutrition-trends.ts.
 */

/** How far back the digest reads: the 30-day period and the 30 days before it. */
export const DIGEST_HISTORY_DAYS = 60;
export const DIGEST_MEALS_SHOWN = 40;
/** Below this share of days with meals a range is marked sparse. */
const SPARSE_BELOW = 0.6;
/** A change smaller than this share of the goal (or of the earlier average) reads as steady. */
const STEADY_WITHIN = 0.08;
const MIN_TREND_DAYS = 3;
const MOSTLY_MET = 0.7;

const LABEL = new Map(INSIGHT_METRICS.map((metric) => [metric.key, metric.label]));
const UNIT = new Map(INSIGHT_METRICS.map((metric) => [metric.key, metric.unit]));
const KIND = new Map(DAILY_GOALS.map((goal) => [goal.key as string, goal.kind]));
const present = (values: ReadonlyArray<number | null>) => values.filter((value): value is number => value !== null);
const figure = (key: InsightMetric, value: number) => `${roundFor(key, value).toLocaleString("en-US")} ${UNIT.get(key)}`;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * How a nutrient moved between two runs of days, oldest first: the earlier run, then
 * the current one. Rising or falling needs both a difference of the averages worth
 * naming and days that lean the same way (the slope of a straight line through them).
 */
export function trendOf(previous: ReadonlyArray<number | null>, current: ReadonlyArray<number | null>, goal: number | null): DigestTrend {
  const before = present(previous);
  const after = present(current);
  if (before.length < MIN_TREND_DAYS || after.length < MIN_TREND_DAYS) return "too_few_days";
  const difference = mean(after)! - mean(before)!;
  const scale = Math.max(goal ?? 0, Math.abs(mean(before)!), 1e-6);
  if (Math.abs(difference) / scale < STEADY_WITHIN) return "steady";
  const points = [...previous, ...current].flatMap((value, index) => (value === null ? [] : [{ x: index, y: value }]));
  const centreX = mean(points.map((point) => point.x))!;
  const centreY = mean(points.map((point) => point.y))!;
  const slope = points.reduce((sum, point) => sum + (point.x - centreX) * (point.y - centreY), 0);
  if (Math.sign(slope) !== Math.sign(difference)) return "unclear";
  return difference > 0 ? "rising" : "falling";
}

/** A day's totals from a list of its meals; used for "yesterday up to the same time of day". */
export function dayFromMeals(date: string, meals: Meal[], waterMl: number | null, goals: NutritionGoals | null): NutritionDay {
  return { date, meals: meals.length, ...sumNutrients(meals.flatMap((meal) => meal.items)), waterMl, goals };
}

const mealClock = (meal: { at: string; utcOffsetSeconds: number }) => new Date(Date.parse(meal.at) + meal.utcOffsetSeconds * 1000).toISOString().slice(11, 16);
const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const nameKey = (name: string) => name.toLowerCase().trim().replace(/\s+/g, " ");

export interface DigestInput {
  period: DigestPeriod;
  today: string;
  /** Local time of the reading, HH:MM. */
  asOf: string;
  alcohol: boolean;
  /** Days with something logged over the last DIGEST_HISTORY_DAYS days and today. */
  days: NutritionDay[];
  history: NutritionGoals[];
  activeEnergy: ReadonlyMap<string, { burnedKcal: number; countedKcal: number }>;
  /** The meals of the period itself, with their items. */
  meals: Meal[];
  /** Today only: yesterday as it stood at the same time of day. */
  previousSoFar?: NutritionDay | undefined;
  weight: DigestWeight | null;
}

/** The dates a period covers and the dates it is compared with. */
export function digestDates(period: DigestPeriod, today: string) {
  if (period === "today") return { current: [today], previous: [addDays(today, -1)] };
  if (period === "yesterday") return { current: [addDays(today, -1)], previous: [addDays(today, -2)] };
  const length = period === "last_7_days" ? 7 : 30;
  return { current: datesBetween(addDays(today, -length), addDays(today, -1)), previous: datesBetween(addDays(today, -2 * length), addDays(today, -length - 1)) };
}

/** What supplied a nutrient in a set of meals, by food name, largest first. */
function sources(meals: Meal[], key: InsightMetric) {
  if (key === "waterMl") return { total: 0, list: [] };
  const byName = new Map<string, { name: string; amount: number; times: number }>();
  let total = 0;
  for (const meal of meals) {
    for (const item of meal.items) {
      const amount = item.nutrients[key];
      if (!amount || amount <= 0) continue;
      // A meal given as totals is one item; it goes by the meal's own name.
      const name = meal.itemised ? item.name : mealLabel(meal);
      const entry = byName.get(nameKey(name)) ?? { name, amount: 0, times: 0 };
      entry.amount += amount;
      entry.times += 1;
      byName.set(nameKey(name), entry);
      total += amount;
    }
  }
  return { total, list: [...byName.values()].sort((a, b) => b.amount - a.amount) };
}

export function computeDigest(input: DigestInput): NutritionDigest {
  const { period, today, history, alcohol } = input;
  const isDay = period === "today" || period === "yesterday";
  const { current, previous } = digestDates(period, today);
  const from = current[0]!;
  const to = current.at(-1)!;
  const byDate = new Map(input.days.map((day) => [day.date, day]));
  const counted = (date: string) => input.activeEnergy.get(date)?.countedKcal ?? 0;
  const lastGoals = goalsOn(history, to);
  const metrics = insightMetrics(alcohol);
  const daysWithMeals = current.filter((date) => (byDate.get(date)?.meals ?? 0) > 0).length;

  // The days a trend is read from. Day view: the 7 days up to the last complete day against the 7 before.
  const trendEnd = period === "today" ? addDays(today, -1) : to;
  const trendCurrent = isDay ? datesBetween(addDays(trendEnd, -6), trendEnd) : current;
  const trendPrevious = isDay ? datesBetween(addDays(trendEnd, -13), addDays(trendEnd, -7)) : previous;
  const sparse = sparseRecorded([...current, ...previous, ...trendCurrent, ...trendPrevious].map((date) => byDate.get(date)));
  const valuesOn = (dates: string[], key: InsightMetric) => dates.map((date) => dayValue(byDate.get(date), key, sparse));

  const day = isDay ? (byDate.get(to) ?? null) : null;
  const dayBefore = isDay ? (period === "today" ? (input.previousSoFar ?? null) : (byDate.get(previous[0]!) ?? null)) : null;
  const lines = new Map<string, GoalLine>(isDay ? judgeDay(day, lastGoals, { alcohol, countedKcal: counted(to) }).map((line) => [line.key, line]) : []);
  /** A single day's figure as it is shown: the total as logged, even where some items lack it. */
  const shown = (source: NutritionDay | null, key: InsightMetric): number | null => {
    if (!source) return null;
    if (key === "waterMl") return source.waterMl;
    if (source.meals === 0) return null;
    return source.totals[key] ?? (isSparseNutrient(key) && sparse.has(key) ? 0 : null);
  };

  const rows: DigestRow[] = [];
  for (const { key, unit } of metrics) {
    const goal = goalFor(lastGoals, key);
    const trend = trendOf(valuesOn(trendPrevious, key), valuesOn(trendCurrent, key), goal);
    const kind = goal === null ? null : KIND.get(key)!;
    if (isDay) {
      const line = lines.get(key);
      const value = line ? line.actual : shown(day, key);
      const before = shown(dayBefore, key);
      if (value === null && goal === null) continue;
      rows.push({
        key, unit, kind, value: value === null ? null : roundFor(key, value), daysCounted: value === null ? 0 : 1, goal,
        ...(line ? { status: line.status, ...(line.remaining === undefined ? {} : { remaining: line.remaining }), ...(line.over === undefined ? {} : { over: line.over }) } : {}),
        ...(key !== "waterMl" && day?.incomplete.includes(key) ? { incomplete: true as const } : {}),
        previous: before === null ? null : roundFor(key, before), previousDays: before === null ? 0 : 1, trend,
      });
      continue;
    }
    const values = current.map((date) => ({ date, value: dayValue(byDate.get(date), key, sparse) })).filter((entry): entry is { date: string; value: number } => entry.value !== null);
    const before = present(valuesOn(previous, key));
    if (values.length === 0 && goal === null) continue;
    const landed = values.flatMap((entry) => landing(key, goalsOn(history, entry.date), entry.value, key === "energyKcal" ? counted(entry.date) : 0) ?? []);
    rows.push({
      key, unit, kind, value: values.length ? roundFor(key, mean(values.map((entry) => entry.value))!) : null, daysCounted: values.length, goal,
      ...(landed.length ? { daysJudged: landed.length, daysMet: landed.filter((result) => result === "met").length, ...(kind === "target" ? {} : { daysOver: landed.filter((result) => result === "over").length }) } : {}),
      previous: before.length ? roundFor(key, mean(before)!) : null, previousDays: before.length, trend,
    });
  }
  const hasGoals = rows.some((row) => row.goal !== null);

  // Per calendar day of a range, for a chart.
  const days: DigestDay[] = current.map((date) => {
    const entry = byDate.get(date);
    const goals = goalsOn(history, date);
    const energy = dayValue(entry, "energyKcal", sparse);
    const zone = energy === null ? null : landing("energyKcal", goals, energy, counted(date));
    const judged = metrics.flatMap(({ key }) => {
      const value = dayValue(entry, key, sparse);
      return value === null ? [] : (landing(key, goals, value, key === "energyKcal" ? counted(date) : 0) ?? []);
    });
    return {
      date, meals: entry?.meals ?? 0, energyKcal: energy === null ? null : Math.round(energy), energyGoal: goalFor(goals, "energyKcal"),
      energyZone: zone === null ? null : zone === "met" ? "within" : zone === "short" ? "under" : "over",
      waterMl: entry?.waterMl ?? null, goalsMet: judged.filter((result) => result === "met").length, goalsJudged: judged.length,
    };
  });

  const active = current.flatMap((date) => input.activeEnergy.get(date) ?? []);
  const eaten = isDay && day && day.meals > 0 ? day.totals.energyKcal : null;

  // ---------- highlights ----------
  const highlights: DigestHighlight[] = [];
  const wholePeriod = isDay ? (period === "today" ? "today so far" : "that day") : "the period";
  if (daysWithMeals > 0) {
    // A limit that was passed, and the food that supplied most of that nutrient.
    const passed = rows
      .filter((entry) => entry.kind === "limit" && (isDay ? entry.status === "over" : (entry.daysOver ?? 0) > 0))
      .sort((a, b) => (isDay ? (b.over ?? 0) / Math.max(b.goal ?? 0, 1) - (a.over ?? 0) / Math.max(a.goal ?? 0, 1) : (b.daysOver ?? 0) - (a.daysOver ?? 0)));
    let named: string | null = null;
    for (const entry of passed) {
      const { total, list } = sources(input.meals, entry.key);
      const top = list[0];
      if (!top) continue;
      const label = LABEL.get(entry.key)!;
      const sharePercent = Math.round((top.amount / total) * 100);
      const lead = isDay ? `${label} ${period === "today" ? "is" : "was"} over its limit` : `${label} was over its limit on ${plural(entry.daysOver!, "day")}`;
      highlights.push({
        code: "largest_source", key: entry.key, unit: entry.unit, name: top.name, amount: roundFor(entry.key, top.amount), times: top.times, sharePercent, daysOver: isDay ? null : entry.daysOver!,
        text: `${lead}. The largest source logged: ${top.name}, ${figure(entry.key, top.amount)}${top.times > 1 ? ` over ${top.times} times` : ""}, ${sharePercent}% of ${wholePeriod}.`,
      });
      if (entry.key === "sugarG") named = nameKey(top.name);
      break;
    }
    const sugar = sources(input.meals, "sugarG");
    if (sugar.list.length > 1 && nameKey(sugar.list[0]!.name) !== named) {
      const top = sugar.list[0]!;
      const sharePercent = Math.round((top.amount / sugar.total) * 100);
      highlights.push({
        code: "sugar_source", name: top.name, amount: roundFor("sugarG", top.amount), times: top.times, sharePercent,
        text: `The largest source of sugar logged: ${top.name}, ${figure("sugarG", top.amount)}${top.times > 1 ? ` over ${top.times} times` : ""}, ${sharePercent}% of ${wholePeriod}.`,
      });
    }
  }
  // Days in a row with energy within the budget zone, counted back from the last complete day.
  let streak = 0;
  for (let date = trendEnd; date >= addDays(today, -DIGEST_HISTORY_DAYS); date = addDays(date, -1)) {
    const energy = dayValue(byDate.get(date), "energyKcal", sparse);
    if (energy === null || landing("energyKcal", goalsOn(history, date), energy, counted(date)) !== "met") break;
    streak++;
  }
  const sparseRange = !isDay && daysWithMeals > 0 && daysWithMeals / current.length < SPARSE_BELOW;
  if (streak >= 3) highlights.push({ code: "energy_streak", days: streak, text: `Energy has been within the budget zone ${streak} days in a row, up to ${trendEnd}.` });
  else if (!isDay && daysWithMeals > 0 && daysWithMeals < current.length) {
    const gaps = current.length - daysWithMeals;
    highlights.push({ code: "logging_gaps", days: gaps, text: `${plural(gaps, "day")} of the period ${gaps === 1 ? "has" : "have"} no meal logged. Averages cover only the days with meals.` });
  }
  const judgedRows = rows.filter((entry) => (isDay ? entry.status !== undefined && entry.status !== "not_recorded" && entry.status !== "unknown" : (entry.daysJudged ?? 0) > 0));
  const allMet = judgedRows.length > 0 && judgedRows.every((entry) => (isDay ? entry.status === "reached" || entry.status === "under" || entry.status === "near" : entry.daysMet! / entry.daysJudged! >= MOSTLY_MET));
  if (allMet) {
    highlights.push({
      code: "all_goals_met", goals: judgedRows.length,
      text: isDay ? `Every goal with a figure was met (${judgedRows.length}).` : `Every goal with a figure was met on at least 7 days in 10 (${judgedRows.length}).`,
    });
  }

  // ---------- meals or habits ----------
  const sorted = [...input.meals].sort((a, b) => a.at.localeCompare(b.at));
  const mealsShown = sorted.slice(0, DIGEST_MEALS_SHOWN).map((meal) => ({
    id: meal.id, time: mealClock(meal), mealType: meal.mealType, name: mealLabel(meal), energyKcal: meal.totals.energyKcal, proteinG: meal.totals.proteinG, carbsG: meal.totals.carbsG, fatG: meal.totals.fatG,
  }));
  const byType = new Map<MealType, number[]>();
  const byName = new Map<string, { name: string; times: number; energyKcal: number }>();
  for (const meal of sorted) {
    byType.set(meal.mealType, [...(byType.get(meal.mealType) ?? []), minutesOf(mealClock(meal))]);
    const name = mealLabel(meal);
    const entry = byName.get(nameKey(name)) ?? { name, times: 0, energyKcal: 0 };
    entry.times += 1;
    entry.energyKcal += meal.totals.energyKcal ?? 0;
    byName.set(nameKey(name), entry);
  }

  return {
    period,
    mode: isDay ? "day" : "range",
    from,
    to,
    asOf: period === "today" ? input.asOf : null,
    calendarDays: current.length,
    daysWithMeals,
    sparse: sparseRange,
    hasGoals,
    comparedWith: {
      from: previous[0]!, to: previous.at(-1)!,
      daysWithMeals: period === "today" ? ((input.previousSoFar?.meals ?? 0) > 0 ? 1 : 0) : previous.filter((date) => (byDate.get(date)?.meals ?? 0) > 0).length,
      ...(period === "today" ? { upTo: input.asOf } : {}),
    },
    rows,
    activeEnergy: active.length ? { days: active.length, burnedKcal: active.reduce((sum, entry) => sum + entry.burnedKcal, 0), countedKcal: active.reduce((sum, entry) => sum + entry.countedKcal, 0) } : null,
    netEnergyKcal: eaten === null ? null : Math.round(eaten - counted(to)),
    weight: input.weight,
    ...(isDay
      ? { meals: mealsShown, ...(sorted.length > mealsShown.length ? { mealsNotShown: sorted.length - mealsShown.length } : {}) }
      : {
          ...(daysWithMeals > 0
            ? {
                habits: {
                  mealsPerDay: Number((sorted.length / daysWithMeals).toFixed(1)),
                  typicalTimes: [...byType].filter(([, times]) => times.length >= 3).map(([mealType, times]) => ({ mealType, time: clock(median(times)), meals: times.length })),
                  topMeals: [...byName.values()].sort((a, b) => b.energyKcal - a.energyKcal).slice(0, 3).map((entry) => ({ ...entry, energyKcal: Math.round(entry.energyKcal) })),
                },
              }
            : {}),
          days,
        }),
    highlights: highlights.slice(0, 3),
  };
}

const STATUS_TEXT: Record<NonNullable<DigestRow["status"]>, string> = {
  reached: "reached", to_go: "not reached", under: "under", near: "close to it", over: "over", not_recorded: "not recorded", unknown: "cannot be judged: some items have no figure",
};
const GOAL_WORD = { budget: "budget", target: "target", limit: "limit" } as const;

/** The digest as a few plain lines, for hosts that read the weekly summary as text. Facts only. */
export function digestText(digest: NutritionDigest): string {
  const range = digest.mode === "range";
  const head = range
    ? `Nutrition from ${digest.from} to ${digest.to}: ${plural(digest.daysWithMeals, "day")} with meals out of ${digest.calendarDays}.`
    : `Nutrition on ${digest.from}${digest.asOf ? ` (today, as of ${digest.asOf})` : ""}: ${plural(digest.meals?.length ?? 0, "meal")} logged.`;
  const lines = [head];
  if (range && digest.daysWithMeals > 0) lines.push("Figures are averages per day, over the days that have a whole figure for that nutrient. Days with nothing logged are left out, not counted as zero.");
  for (const row of digest.rows) {
    const label = LABEL.get(row.key)!;
    const value = row.value === null ? "not recorded" : `${figure(row.key, row.value)}${range ? ` a day over ${plural(row.daysCounted, "day")}` : ""}`;
    const goal = row.goal === null || row.kind === null ? "" : `; ${GOAL_WORD[row.kind]} ${figure(row.key, row.goal)}`;
    const judged = range
      ? row.daysJudged
        ? `; ${row.kind === "budget" ? "within the budget zone" : row.kind === "limit" ? "within the limit" : "reached"} on ${row.daysMet} of ${plural(row.daysJudged, "day")}${row.daysOver ? `, over on ${row.daysOver}` : ""}`
        : ""
      : row.status
        ? ` (${STATUS_TEXT[row.status]})`
        : "";
    lines.push(`- ${label}: ${value}${goal}${judged}`);
  }
  if (!digest.hasGoals) lines.push("No nutrition goals are set.");
  if (digest.activeEnergy) lines.push(`Exercise energy: ${digest.activeEnergy.burnedKcal.toLocaleString("en-US")} kcal burned on ${plural(digest.activeEnergy.days, "day")}, ${digest.activeEnergy.countedKcal.toLocaleString("en-US")} kcal counted against intake.`);
  const weight = digest.weight;
  if (weight?.latest) {
    lines.push(
      `Weight: ${weight.latest.kg} kg on ${weight.latest.date}${weight.trendKg === null ? "" : `, trend ${weight.trendKg} kg`}${weight.weeklyRateKg === null ? "" : `, ${weight.weeklyRateKg > 0 ? "+" : ""}${weight.weeklyRateKg} kg a week`}${weight.targetKg === null ? "" : `, target ${weight.targetKg} kg`}.`,
    );
  }
  for (const highlight of digest.highlights) lines.push(highlight.text);
  lines.push("Figures are estimates. This is information, not dietary or medical advice.");
  return lines.join("\n");
}

export async function getNutritionDigest(db: Db, userId: string, options: { period: DigestPeriod; now: Date; timeZone: string; alcohol: boolean }): Promise<NutritionDigest> {
  const { period, now } = options;
  const today = localDateInZone(now, options.timeZone);
  const asOf = new Date(now.getTime() + zoneOffsetSeconds(now, options.timeZone) * 1000).toISOString().slice(11, 16);
  const { current, previous } = digestDates(period, today);
  const from = current[0]!;
  const to = current.at(-1)!;
  const earliest = addDays(today, -DIGEST_HISTORY_DAYS);
  const history = await getGoalHistory(db, userId);
  const range = period === "last_30_days" ? "30d" : "7d";
  const [days, active, meals, trend, cutMeals, cutWater] = await Promise.all([
    getNutritionDays(db, userId, earliest, today),
    getActiveEnergy(db, userId, earliest, today),
    listMeals(db, userId, from, to),
    getWeightTrend(db, userId, { range, to, targetKg: goalsOn(history, to)?.targetWeightKg ?? null }),
    period === "today" ? listMeals(db, userId, previous[0]!, previous[0]!) : Promise.resolve([]),
    period === "today" ? listWater(db, userId, previous[0]!, previous[0]!) : Promise.resolve([]),
  ]);
  const view = presentWeightTrend(trend, range, false);
  const weight: DigestWeight | null =
    view.latest || view.target
      ? {
          range, daysWithReadings: view.daysWithReadings, latest: view.latest, trendKg: view.trendKg, weeklyRateKg: view.weeklyRateKg, change: view.change,
          targetKg: view.target?.targetKg ?? goalsOn(history, to)?.targetWeightKg ?? null, remainingKg: view.target?.remainingKg ?? null,
        }
      : null;
  // Yesterday as it stood at this time of day, so "today so far" is compared like with like.
  const water = cutWater.filter((entry) => mealClock(entry) <= asOf);
  const previousSoFar =
    period === "today"
      ? dayFromMeals(previous[0]!, cutMeals.filter((meal) => mealClock(meal) <= asOf), water.length ? water.reduce((sum, entry) => sum + entry.volumeMl, 0) : null, goalsOn(history, previous[0]!))
      : undefined;
  return computeDigest({
    period, today, asOf, alcohol: options.alcohol, days, history, meals, previousSoFar, weight,
    activeEnergy: new Map(active.map((day) => [day.date, { burnedKcal: day.burnedKcal, countedKcal: day.countedKcal }])),
  });
}
