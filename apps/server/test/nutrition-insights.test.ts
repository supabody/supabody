/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */
import { HEADLINE_KEYS, type HeadlineNutrient, type MealType, NUTRITION_GOAL_KEYS, type NutrientValues, type NutritionGoalValues } from "@supabody/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { WEEKLY_SUMMARY_URI } from "../src/mcp/tools/nutrition-insights.js";
import type { NutritionDay, NutritionGoals } from "../src/read/nutrition.js";
import { computeDigest, digestDates, digestText, trendOf } from "../src/read/nutrition-digest.js";
import {
  type MealRow, computeMealPatterns, computePeriods, computeTrends, dayValue, landing, median, periodBounds, periodKey, periodSpanStart, sparseRecorded, stdDev,
} from "../src/read/nutrition-trends.js";
import { startTestApp } from "./harness.js";

const blank = Object.fromEntries(HEADLINE_KEYS.map((key) => [key, null])) as NutrientValues;
const day = (date: string, values: Partial<NutrientValues> | null, extra: { incomplete?: HeadlineNutrient[]; waterMl?: number } = {}): NutritionDay => ({
  date, meals: values ? 1 : 0, totals: { ...blank, ...values }, incomplete: extra.incomplete ?? [], waterMl: extra.waterMl ?? null, goals: null,
});
const goals = (effectiveFrom: string, values: Partial<NutritionGoalValues>): NutritionGoals => ({
  effectiveFrom, ...(Object.fromEntries(NUTRITION_GOAL_KEYS.map((key) => [key, null])) as NutritionGoalValues), ...values,
});
const NONE: ReadonlySet<never> = new Set();

describe("which days count", () => {
  it("leaves out days with nothing logged, nutrients not recorded and partly recorded totals", () => {
    expect(dayValue(undefined, "energyKcal", NONE)).toBeNull();
    expect(dayValue(day("2026-12-01", null, { waterMl: 500 }), "energyKcal", NONE)).toBeNull();
    expect(dayValue(day("2026-12-01", { energyKcal: 2000 }), "fibreG", NONE)).toBeNull();
    expect(dayValue(day("2026-12-01", { energyKcal: 2000, fibreG: 12 }, { incomplete: ["fibreG"] }), "fibreG", NONE)).toBeNull();
    expect(dayValue(day("2026-12-01", { energyKcal: 2000, fibreG: 0 }), "fibreG", NONE)).toBe(0);
  });

  it("counts water on the days it was logged, with or without meals", () => {
    expect(dayValue(day("2026-12-01", null, { waterMl: 500 }), "waterMl", NONE)).toBe(500);
    expect(dayValue(day("2026-12-01", { energyKcal: 2000 }), "waterMl", NONE)).toBeNull();
  });

  it("reads a day with meals and no caffeine figure as none only once caffeine is recorded somewhere", () => {
    const plain = day("2026-12-01", { energyKcal: 2000 });
    const coffee = day("2026-12-02", { energyKcal: 2000, caffeineMg: 95 });
    expect(dayValue(plain, "caffeineMg", sparseRecorded([plain]))).toBeNull();
    expect(dayValue(plain, "caffeineMg", sparseRecorded([plain, coffee]))).toBe(0);
    expect(dayValue(day("2026-12-03", null), "caffeineMg", sparseRecorded([coffee]))).toBeNull();
  });
});

describe("how a day lands against its goal", () => {
  const set = goals("2026-01-01", { energyKcal: 2000, proteinG: 100, sugarG: 50, alcoholG: 0, fibreG: 0 });
  it("a target is met or short, a limit met or over, and a limit of 0 is real", () => {
    expect(landing("proteinG", set, 100)).toBe("met");
    expect(landing("proteinG", set, 99.9)).toBe("short");
    expect(landing("sugarG", set, 50)).toBe("met");
    expect(landing("sugarG", set, 50.2)).toBe("over");
    expect(landing("alcoholG", set, 0)).toBe("met");
    expect(landing("alcoholG", set, 5)).toBe("over");
  });
  it("energy is within the zone from 90% of the budget to the budget, after counted exercise energy", () => {
    expect(landing("energyKcal", set, 1799)).toBe("short");
    expect(landing("energyKcal", set, 1800)).toBe("met");
    expect(landing("energyKcal", set, 2000)).toBe("met");
    expect(landing("energyKcal", set, 2001)).toBe("over");
    expect(landing("energyKcal", set, 2300, 300)).toBe("met");
  });
  it("no goal, a target of 0 and a nutrient without goals give nothing to judge", () => {
    expect(landing("carbsG", set, 200)).toBeNull();
    expect(landing("fibreG", set, 10)).toBeNull();
    expect(landing("transFatG", set, 1)).toBeNull();
    expect(landing("proteinG", null, 100)).toBeNull();
  });
});

describe("trailing 7, 14 and 30 days", () => {
  const today = "2026-12-02";
  const history = [goals("2026-11-30", { energyKcal: 2200, proteinG: 100, sodiumMg: 2300 }), goals("2026-11-01", { energyKcal: 2200, proteinG: 90, sodiumMg: 2300 })];
  const days = [
    day("2026-11-10", { energyKcal: 3000, proteinG: 150 }),
    day("2026-11-27", null, { waterMl: 1000 }),
    day("2026-11-28", { energyKcal: 1600, proteinG: 60, fibreG: 10 }, { incomplete: ["fibreG"], waterMl: 1500 }),
    day("2026-11-30", { energyKcal: 2400, proteinG: 80, alcoholG: 14 }),
    day("2026-12-01", { energyKcal: 2000, proteinG: 100, fibreG: 20, caffeineMg: 95 }),
    day("2026-12-02", { energyKcal: 500 }),
  ];
  const input = { days, history, counted: new Map(), to: today, today, lookbackFrom: "2025-12-02", alcohol: false, includeSeries: true };
  const trends = computeTrends(input);
  const metric = (key: string, from = trends) => from.metrics.find((entry) => entry.key === key)!;

  it("stops at yesterday while today is running, and reports today beside it", () => {
    expect(trends.completeThrough).toBe("2026-12-01");
    expect(trends.todaySoFar).toEqual({ meals: 1, energyKcal: 500 });
    expect(trends.windows).toEqual([
      { days: 7, from: "2026-11-25", to: "2026-12-01", daysWithMeals: 3, daysWithWater: 2 },
      { days: 14, from: "2026-11-18", to: "2026-12-01", daysWithMeals: 3, daysWithWater: 2 },
      { days: 30, from: "2026-11-02", to: "2026-12-01", daysWithMeals: 4, daysWithWater: 2 },
    ]);
    const past = computeTrends({ ...input, to: "2026-11-30" });
    expect(past).toMatchObject({ completeThrough: "2026-11-30", todaySoFar: null });
    expect(metric("energyKcal", past).windows[0]).toMatchObject({ average: 2000, daysCounted: 2 });
  });

  it("averages over the days that count, with the standard deviation and the day count", () => {
    expect(metric("energyKcal").windows).toEqual([
      { days: 7, average: 2000, daysCounted: 3, stdDev: 400, daysJudged: 3, daysMet: 1, daysOver: 1 },
      { days: 14, average: 2000, daysCounted: 3, stdDev: 400, daysJudged: 3, daysMet: 1, daysOver: 1 },
      { days: 30, average: 2250, daysCounted: 4, stdDev: 597, daysJudged: 4, daysMet: 1, daysOver: 2 },
    ]);
    // Fibre: one day has none and one has it on only some items, so one day counts and no spread can be given.
    expect(metric("fibreG")).toMatchObject({ kind: null, goal: null, windows: [{ days: 7, average: 20, daysCounted: 1, stdDev: null }, {}, {}] });
    expect(metric("fibreG").windows[0]).not.toHaveProperty("daysMet");
    expect(metric("waterMl").windows[0]).toMatchObject({ average: 1250, daysCounted: 2 });
    // Caffeine was recorded once, so the other days with meals count as none.
    expect(metric("caffeineMg").windows[0]).toMatchObject({ average: 32, daysCounted: 3 });
    expect(stdDev([5])).toBeNull();
  });

  it("judges each day against the goal in force that day", () => {
    // 60 against 90 and 80 against 100 are short; 100 against 100 is met.
    expect(metric("proteinG")).toMatchObject({ kind: "target", goal: 100, goalChanged: true, metStreakDays: 1 });
    expect(metric("proteinG").windows[0]).toEqual({ days: 7, average: 80, daysCounted: 3, stdDev: 20, daysJudged: 3, daysMet: 1 });
    expect(metric("energyKcal")).not.toHaveProperty("goalChanged");
  });

  it("keeps a goal whose nutrient was never recorded, as not recorded rather than zero", () => {
    expect(metric("sodiumMg")).toMatchObject({ kind: "limit", goal: 2300, highest: null, lowest: null, metStreakDays: 0 });
    expect(metric("sodiumMg").windows[2]).toEqual({ days: 30, average: null, daysCounted: 0, stdDev: null });
    expect(trends.metrics.map((entry) => entry.key)).not.toContain("transFatG");
  });

  it("gives the highest and lowest day, the days nearest to and furthest from the energy budget, and logging streaks", () => {
    expect(metric("energyKcal")).toMatchObject({ highest: { date: "2026-11-10", value: 3000 }, lowest: { date: "2026-11-28", value: 1600 } });
    expect(trends.energyDays).toEqual({ closestToGoal: { date: "2026-11-30", value: 2400, goal: 2200 }, furthestFromGoal: { date: "2026-11-10", value: 3000, goal: 2200 } });
    // Today, yesterday and the day before have meals; the 29th has none.
    expect(trends.logging).toEqual({ currentStreakDays: 3, longestStreakDays: 3, lookbackDays: 366 });
    // A day not logged yet today does not end the streak.
    expect(computeTrends({ ...input, days: days.slice(0, -1) }).logging.currentStreakDays).toBe(2);
  });

  it("takes counted exercise energy off before judging the energy budget", () => {
    const net = computeTrends({ ...input, counted: new Map([["2026-11-30", { countedKcal: 300 }]]) });
    expect(metric("energyKcal", net).windows[0]).toMatchObject({ average: 2000, daysMet: 2, daysOver: 0 });
    expect(net.energyJudgedNet).toBe(true);
    expect(trends.energyJudgedNet).toBe(false);
  });

  it("returns the daily series for a chart, with gaps as null", () => {
    const series = trends.series!;
    expect(series.dates).toHaveLength(30);
    expect(series.dates.at(-1)).toBe("2026-12-01");
    expect(series.values.energyKcal!.slice(-4)).toEqual([1600, null, 2400, 2000]);
    expect(series.meals.slice(-4)).toEqual([1, 0, 1, 1]);
    expect(series.energyGoal!.at(-1)).toBe(2200);
    expect(computeTrends({ ...input, includeSeries: false })).not.toHaveProperty("series");
  });

  it("shows alcohol only while alcohol tracking is on", () => {
    expect(JSON.stringify(trends)).not.toContain("alcohol");
    const on = computeTrends({ ...input, alcohol: true });
    expect(metric("alcoholG", on).windows[0]).toMatchObject({ average: 4.7, daysCounted: 3 });
  });
});

describe("calendar periods", () => {
  it("keys weeks by their Monday across a year end, and knows months, leap days and quarters", () => {
    expect(periodKey("2027-01-01", "week")).toBe("2026-12-28");
    expect(periodBounds("2026-12-28", "week")).toEqual({ from: "2026-12-28", to: "2027-01-03" });
    expect(periodBounds(periodKey("2024-02-10", "month"), "month")).toEqual({ from: "2024-02-01", to: "2024-02-29" });
    expect(periodBounds(periodKey("2026-11-15", "quarter"), "quarter")).toEqual({ from: "2026-10-01", to: "2026-12-31" });
    expect(periodBounds(periodKey("2026-02-15", "quarter"), "quarter")).toEqual({ from: "2026-01-01", to: "2026-03-31" });
    expect(periodBounds(periodKey("2026-11-15", "year"), "year")).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(periodSpanStart("2026-12-01", "quarter", 2)).toBe("2026-07-01");
    expect(periodSpanStart("2026-01-15", "month", 3)).toBe("2025-11-01");
  });

  const today = "2026-12-02";
  const history = [goals("2026-11-30", { energyKcal: 2200, proteinG: 100, sodiumMg: 2300 }), goals("2026-11-01", { energyKcal: 2200, proteinG: 90, sodiumMg: 2300 })];
  const days = [
    day("2026-09-15", { energyKcal: 2000 }),
    day("2026-11-10", { energyKcal: 3000, proteinG: 150, fibreG: 30 }),
    day("2026-11-28", { energyKcal: 1000, proteinG: 95 }),
    day("2026-11-30", { energyKcal: 2100, proteinG: 80 }),
    day("2026-12-01", { energyKcal: 2000, proteinG: 100 }),
    day("2026-12-02", { energyKcal: 500 }),
  ];
  const input = { days, history, counted: new Map(), to: today, today, groupBy: "month" as const, count: 12, firstMealDate: "2026-09-15", alcohol: false };
  const periods = computePeriods(input);

  it("lists periods newest first, drops those before the first meal and keeps empty ones after it", () => {
    expect(periods.rows.map((row) => [row.key, row.daysWithMeals, row.calendarDays, row.partial])).toEqual([
      ["2026-12", 1, 1, true],
      ["2026-11", 3, 30, false],
      ["2026-10", 0, 31, false],
      ["2026-09", 1, 30, false],
    ]);
    expect(periods.rows[2]).toMatchObject({ average: {}, daysCounted: {}, judged: {} });
    expect(computePeriods({ ...input, count: 2 }).rows).toHaveLength(2);
    expect(computePeriods({ ...input, firstMealDate: null }).rows).toEqual([]);
  });

  it("averages per day with meals and judges every day against its own goals", () => {
    const november = periods.rows[1]!;
    expect(november.average).toEqual({ energyKcal: 2033, proteinG: 108.3 });
    expect(november.daysCounted).toEqual({ energyKcal: 3, proteinG: 3 });
    // 3000 is over, 1000 is short of the zone, 2100 is within it. Protein: 150 and 95 meet 90; 80 misses the 100 that applied from the 30th.
    expect(november.judged).toEqual({ energyKcal: { days: 3, met: 1, over: 1 }, proteinG: { days: 3, met: 2 } });
    expect(november).toMatchObject({ goals: { energyKcal: 2200, proteinG: 100, sodiumMg: 2300 }, goalsChanged: true, daysAllMet: 0, daysUnderHalfEnergyGoal: 1 });
    expect(periods.rows[0]).toMatchObject({ goalsChanged: false, daysAllMet: 1, judged: { energyKcal: { days: 1, met: 1, over: 0 } } });
  });

  it("makes nothing up for the time before goals existed", () => {
    expect(periods.rows[3]).toMatchObject({ goals: null, goalsChanged: false, judged: {}, daysAllMet: null, daysUnderHalfEnergyGoal: null });
  });

  it("carries energy and the macronutrients, and other nutrients only where a goal exists", () => {
    expect(periods.metrics).toEqual(["energyKcal", "proteinG", "carbsG", "fatG", "sodiumMg"]);
    expect(periods.rows[1]!.average).not.toHaveProperty("fibreG");
  });
});

describe("meal patterns", () => {
  // 1 November 2026 is a Sunday.
  const date = (number: number) => `2026-11-${String(number).padStart(2, "0")}`;
  const weekend = (number: number) => [1, 7, 8, 14].includes(number);
  const numbers = Array.from({ length: 14 }, (_, index) => index + 1);
  const meal = (number: number, mealType: MealType, time: string, energyKcal: number): MealRow => ({
    id: `${number}-${mealType}`, date: date(number), minutes: Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), mealType, energyKcal,
  });
  const days = numbers.map((number) => day(date(number), { energyKcal: weekend(number) ? 2600 : 2000, proteinG: number <= 2 ? null : 100 }));
  const meals = numbers.flatMap((number) => [
    ...(number % 2 === 0 ? [meal(number, "breakfast", "07:30", 400)] : []),
    meal(number, "lunch", "12:30", [3, 6, 9].includes(number) ? 900 : 500),
    meal(number, "dinner", number <= 4 ? "21:00" : "18:30", 700),
  ]);
  const patterns = computeMealPatterns({ days, meals, from: date(1), to: date(14) });
  const pattern = (name: string, from = patterns) => from.patterns.find((entry) => entry.pattern === name)!;

  it("compares groups of days and says how many days stand behind each", () => {
    expect(pattern("weekend")).toEqual({
      pattern: "weekend", status: "ok", minDaysPerGroup: 3, energyDifferenceKcal: 600,
      groups: [{ group: "weekend", days: 4, energyKcal: 2600, proteinG: 100, proteinDays: 3 }, { group: "weekday", days: 10, energyKcal: 2000, proteinG: 100, proteinDays: 9 }],
    });
    expect(pattern("breakfast")).toMatchObject({ status: "ok", groups: [{ group: "with", days: 7 }, { group: "without", days: 7 }] });
    expect(pattern("late_dinner")).toMatchObject({ status: "ok", threshold: { fromHour: 20 }, groups: [{ group: "late", days: 4 }, { group: "earlier", days: 10 }] });
    // A large lunch is measured against the user's own median lunch (500 kcal), not a fixed figure.
    expect(pattern("large_lunch")).toMatchObject({ status: "ok", threshold: { energyKcal: 625 }, groups: [{ group: "large", days: 3 }, { group: "other", days: 11 }] });
  });

  it("lists how often each kind of meal is logged, its usual time, and energy per weekday", () => {
    expect(patterns.mealTypes).toEqual([
      { mealType: "breakfast", days: 7, meals: 7, medianTime: "07:30" },
      { mealType: "lunch", days: 14, meals: 14, medianTime: "12:30" },
      { mealType: "dinner", days: 14, meals: 14, medianTime: "18:30" },
    ]);
    expect(patterns.weekdays).toHaveLength(7);
    expect(patterns.weekdays[0]).toEqual({ weekday: 1, days: 2, energyKcal: 2000 });
    expect(patterns.weekdays[6]).toEqual({ weekday: 7, days: 2, energyKcal: 2600 });
    expect(median([3, 1, 2, 4])).toBe(2);
  });

  it("says not enough data instead of a pattern when the days are too few", () => {
    const thin = computeMealPatterns({ days: days.slice(0, 5), meals, from: date(1), to: date(14) });
    expect(thin.daysWithMeals).toBe(5);
    for (const entry of thin.patterns) {
      expect(entry.status).toBe("not_enough_data");
      expect(entry).not.toHaveProperty("energyDifferenceKcal");
      expect(entry.groups.every((group) => group.energyKcal === null && group.proteinG === null)).toBe(true);
    }
    expect(pattern("weekend", thin).groups.map((group) => group.days)).toEqual([1, 4]);
    // Enough days overall, but only two late dinners: that one comparison is not made.
    const fewLate = computeMealPatterns({ days, meals: meals.map((entry) => (entry.mealType === "dinner" && entry.date > date(2) ? { ...entry, minutes: 18 * 60 } : entry)), from: date(1), to: date(14) });
    expect(pattern("late_dinner", fewLate).status).toBe("not_enough_data");
    expect(pattern("weekend", fewLate).status).toBe("ok");
  });

  it("names days far from the mean only with ten days or more", () => {
    expect(patterns.outliers).toMatchObject({ status: "ok", days: [] });
    const spike = days.map((entry) => (entry.date === date(5) ? day(entry.date, { energyKcal: 6000 }) : day(entry.date, { energyKcal: 2000 })));
    const found = computeMealPatterns({ days: spike, meals: [], from: date(1), to: date(14) }).outliers;
    expect(found).toMatchObject({ status: "ok", meanKcal: 2286, days: [{ date: date(5), value: 6000, differenceKcal: 3714 }] });
    expect(computeMealPatterns({ days: spike.slice(0, 9), meals: [], from: date(1), to: date(14) }).outliers).toMatchObject({ status: "not_enough_data", meanKcal: null, days: [] });
  });
});

describe("direction of a nutrient between two periods", () => {
  it("needs three days on each side", () => {
    expect(trendOf([100, 100], [200, 200, 200], null)).toBe("too_few_days");
    expect(trendOf([100, null, 100, 100], [200, null, null, 200], null)).toBe("too_few_days");
  });
  it("is steady within 8% of the goal or of the earlier average", () => {
    expect(trendOf([100, 100, 100], [100, 102, 104], null)).toBe("steady");
    expect(trendOf([100, 100, 100], [110, 110, 110], 200)).toBe("steady");
    expect(trendOf([100, 100, 100], [110, 110, 110], null)).toBe("rising");
  });
  it("is rising or falling only when the days lean the same way as the averages", () => {
    expect(trendOf([100, 200, 300], [150, 100, 50], null)).toBe("falling");
    expect(trendOf([400, 200, 0], [250, 250, 250], null)).toBe("unclear");
  });
});

describe("digest of one period (computed)", () => {
  const today = "2026-12-02";
  it("covers the right days and compares with the days before", () => {
    expect(digestDates("today", today)).toEqual({ current: ["2026-12-02"], previous: ["2026-12-01"] });
    expect(digestDates("yesterday", today)).toEqual({ current: ["2026-12-01"], previous: ["2026-11-30"] });
    const week = digestDates("last_7_days", today);
    expect([week.current[0], week.current.at(-1), week.previous[0], week.previous.at(-1)]).toEqual(["2026-11-25", "2026-12-01", "2026-11-18", "2026-11-24"]);
    expect(digestDates("last_30_days", today).previous[0]).toBe("2026-10-03");
  });

  it("without goals there is no status, no judgement and no highlight about goals", () => {
    const digest = computeDigest({
      period: "yesterday", today, asOf: "09:00", alcohol: false, history: [], activeEnergy: new Map(), meals: [], weight: null,
      days: [day("2026-12-01", { energyKcal: 2000, proteinG: 90 })],
    });
    expect(digest).toMatchObject({ mode: "day", hasGoals: false, asOf: null, highlights: [], netEnergyKcal: 2000 });
    expect(digest.rows.map((row) => row.key)).toEqual(["energyKcal", "proteinG"]);
    expect(digest.rows[0]).toEqual({ key: "energyKcal", unit: "kcal", kind: null, value: 2000, daysCounted: 1, goal: null, previous: null, previousDays: 0, trend: "too_few_days" });
    expect(digestText(digest)).toContain("No nutrition goals are set.");
  });

  it("an empty period says so and invents no zero", () => {
    const digest = computeDigest({ period: "last_7_days", today, asOf: "09:00", alcohol: false, history: [goals("2026-01-01", { sodiumMg: 2300 })], activeEnergy: new Map(), meals: [], weight: null, days: [] });
    expect(digest).toMatchObject({ daysWithMeals: 0, sparse: false, highlights: [] });
    expect(digest).not.toHaveProperty("habits");
    expect(digest.rows).toEqual([{ key: "sodiumMg", unit: "mg", kind: "limit", value: null, daysCounted: 0, goal: 2300, previous: null, previousDays: 0, trend: "too_few_days" }]);
    expect(digestText(digest)).toContain("- Sodium: not recorded; limit 2,300 mg");
  });
});

/* ---------- through the assistant's tools, against the database ---------- */

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ZONE = "Europe/Helsinki";
const today = localDateInZone(new Date(), ZONE);
const ago = (days: number) => addDays(today, -days);
const macros = (energyKcal: number, proteinG = 0, carbsG = 0, fatG = 0) => ({ energyKcal, proteinG, carbsG, fatG });

async function assistant(email: string) {
  const user = await t.createUser(email, ["nutrition", "body", "activity", "health_metrics", "assistant_access"]);
  await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: ZONE }) });
  return { ...user, ...(await t.connectAssistant(user.api)) };
}

describe("nutrition analytics tools", () => {
  let user: Awaited<ReturnType<typeof assistant>>;
  beforeAll(async () => {
    user = await assistant("insights@example.com");
    const { call } = user;
    await call("set_nutrition_goals", { effectiveFrom: ago(40), energyKcal: 2200, proteinG: 100, sodiumMg: 2000, waterMl: 2000, alcoholG: 0 });
    for (let back = 10; back >= 1; back--) {
      if (back === 4) continue;
      await call("log_meal", { at: `${ago(back)}T12:30`, name: "Lunch bowl", mealType: "lunch", totals: { ...macros(2100, 110, 250, 70), sodiumMg: 1500 } });
    }
    const pizza = { name: "Pizza", ...macros(900, 30, 100, 35), sodiumMg: 1800, sugarG: 8, addedSugarG: 2 };
    const cola = { name: "Cola", ...macros(140, 0, 35, 0), sodiumMg: 10, sugarG: 35, addedSugarG: 35 };
    await call("log_meal", { at: `${ago(2)}T19:30`, name: "Pizza evening", mealType: "dinner", items: [pizza, cola, { name: "Beer", ...macros(150, 1, 12, 0), sodiumMg: 10, sugarG: 0, addedSugarG: 0, alcoholG: 14 }] });
    await call("log_meal", { at: `${ago(1)}T19:30`, name: "Pizza evening", mealType: "dinner", items: [pizza, cola] });
    await call("log_water", { volumeMl: 2500, at: `${ago(1)}T15:00` });
    await call("log_measurement", { metric: "weight", value: 72, at: `${ago(3)}T07:00` });
    await call("log_measurement", { metric: "weight", value: 71.6, at: `${ago(1)}T07:00` });
    await call("log_meal", { name: "Porridge", mealType: "breakfast", totals: macros(400, 12, 60, 8) });
  });

  it("registers the three tools as read-only and the weekly summary as a resource", async () => {
    const { tools } = await user.client.listTools();
    for (const name of ["get_nutrition_trends", "get_meal_patterns", "get_nutrition_digest"]) {
      const tool = tools.find((entry) => entry.name === name)!;
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool.description).toMatch(/not dietary or medical advice/);
    }
    // The two recaps point at each other, so an assistant knows which covers what.
    expect(tools.find((entry) => entry.name === "check_in")!.description).toMatch(/not food: .* get_nutrition_digest/);
    expect(tools.find((entry) => entry.name === "get_nutrition_digest")!.description).toMatch(/check_in reports what is new in training/);
    const { resources } = await user.client.listResources();
    expect(resources.map((resource) => resource.uri)).toContain(WEEKLY_SUMMARY_URI);
  });

  it("get_nutrition_digest: the last 7 days against goals, the week before, water, weight, habits and highlights", async () => {
    const digest = await user.call<any>("get_nutrition_digest", { period: "last_7_days" });
    expect(digest).toMatchObject({ period: "last_7_days", mode: "range", from: ago(7), to: ago(1), asOf: null, calendarDays: 7, daysWithMeals: 6, sparse: false, hasGoals: true });
    expect(digest.comparedWith).toEqual({ from: ago(14), to: ago(8), daysWithMeals: 3 });
    const row = (key: string) => digest.rows.find((entry: any) => entry.key === key);
    // Four days of 2100 are within the zone of the 2200 budget; the two pizza days are over it.
    expect(row("energyKcal")).toEqual({ key: "energyKcal", unit: "kcal", kind: "budget", value: 2472, daysCounted: 6, goal: 2200, daysJudged: 6, daysMet: 4, daysOver: 2, previous: 2100, previousDays: 3, trend: "rising" });
    expect(row("proteinG")).toMatchObject({ kind: "target", value: 120.2, daysMet: 6, daysJudged: 6 });
    expect(row("proteinG")).not.toHaveProperty("daysOver");
    expect(row("sodiumMg")).toMatchObject({ kind: "limit", value: 2105, daysCounted: 6, daysMet: 4, daysOver: 2 });
    expect(row("waterMl")).toMatchObject({ value: 2500, daysCounted: 1, goal: 2000, daysMet: 1 });
    // Sugar is on the dinners but not on the lunches of the same days: no day has a whole figure, so there is no row.
    expect(row("sugarG")).toBeUndefined();
    expect(digest.weight).toMatchObject({ range: "7d", latest: { date: ago(1), kg: 71.6 }, change: { kg: -0.4 }, daysWithReadings: 2 });
    expect(digest.habits.mealsPerDay).toBe(1.3);
    expect(digest.habits.typicalTimes).toEqual([{ mealType: "lunch", time: "12:30", meals: 6 }]);
    expect(digest.habits.topMeals[0]).toEqual({ name: "Lunch bowl", times: 6, energyKcal: 12600 });
    expect(digest.days).toHaveLength(7);
    expect(digest.days[3]).toEqual({ date: ago(4), meals: 0, energyKcal: null, energyGoal: 2200, energyZone: null, waterMl: null, goalsMet: 0, goalsJudged: 0 });
    expect(digest.days[6]).toMatchObject({ date: ago(1), meals: 2, energyKcal: 3140, energyZone: "over", waterMl: 2500, goalsMet: 2, goalsJudged: 4 });
    expect(digest.highlights.map((highlight: any) => highlight.code)).toEqual(["largest_source", "sugar_source", "logging_gaps"]);
    expect(digest.highlights[0]).toMatchObject({ key: "sodiumMg", name: "Lunch bowl", amount: 9000, times: 6, daysOver: 2, sharePercent: 71 });
    expect(digest.highlights[0].text).toBe("Sodium was over its limit on 2 days. The largest source logged: Lunch bowl, 9,000 mg over 6 times, 71% of the period.");
    expect(digest.highlights[1]).toMatchObject({ name: "Cola", amount: 70, times: 2, sharePercent: 81 });
    expect(digest.highlights[2]).toMatchObject({ days: 1 });
    expect(digest).not.toHaveProperty("meals");
  });

  it("get_nutrition_digest: yesterday as one day, and today so far against yesterday at the same time", async () => {
    const yesterday = await user.call<any>("get_nutrition_digest");
    expect(yesterday).toMatchObject({ period: "yesterday", mode: "day", from: ago(1), to: ago(1), daysWithMeals: 1, netEnergyKcal: 3140 });
    expect(yesterday.rows.find((row: any) => row.key === "energyKcal")).toMatchObject({ value: 3140, goal: 2200, status: "over", over: 940, previous: 3290 });
    expect(yesterday.rows.find((row: any) => row.key === "proteinG")).toMatchObject({ value: 140, status: "reached" });
    // A day view shows the total as logged and flags it, as get_goal_progress does.
    expect(yesterday.rows.find((row: any) => row.key === "sugarG")).toMatchObject({ value: 43, incomplete: true, goal: null });
    expect(yesterday.meals.map((meal: any) => [meal.time, meal.name, meal.mealType, meal.energyKcal])).toEqual([["12:30", "Lunch bowl", "lunch", 2100], ["19:30", "Pizza evening", "dinner", 1040]]);
    expect(yesterday).not.toHaveProperty("habits");
    expect(yesterday).not.toHaveProperty("days");

    const now = await user.call<any>("get_nutrition_digest", { period: "today" });
    expect(now).toMatchObject({ period: "today", from: today, to: today, daysWithMeals: 1 });
    expect(now.asOf).toMatch(/^\d{2}:\d{2}$/);
    expect(now.comparedWith).toMatchObject({ from: ago(1), to: ago(1), upTo: now.asOf });
    expect(now.rows.find((row: any) => row.key === "energyKcal")).toMatchObject({ value: 400, status: "under", remaining: 1800 });
    expect(now.meals).toHaveLength(1);
    await expect(user.call("get_nutrition_digest", { period: "last_year" })).rejects.toThrow();
  });

  it("get_nutrition_trends: 7/14/30-day figures, today apart, and calendar periods on request", async () => {
    const trends = await user.call<any>("get_nutrition_trends");
    expect(trends).toMatchObject({ to: today, today, completeThrough: ago(1), todaySoFar: { meals: 1, energyKcal: 400 }, logging: { currentStreakDays: 4, longestStreakDays: 6 } });
    const energy = trends.metrics.find((metric: any) => metric.key === "energyKcal");
    expect(energy.windows[0]).toMatchObject({ days: 7, average: 2472, daysCounted: 6, daysJudged: 6, daysMet: 4, daysOver: 2 });
    expect(energy.windows[2]).toMatchObject({ days: 30, daysCounted: 9 });
    expect(energy).toMatchObject({ kind: "budget", goal: 2200, highest: { date: ago(2), value: 3290 }, metStreakDays: 0 });
    expect(trends.series.dates).toHaveLength(30);
    expect(trends.series.values.energyKcal.at(-1)).toBe(3140);
    expect(trends).not.toHaveProperty("periods");

    const grouped = await user.call<any>("get_nutrition_trends", { groupBy: "week", includeSeries: false });
    expect(grouped).not.toHaveProperty("series");
    expect(grouped.periods).toMatchObject({ groupBy: "week", metrics: ["energyKcal", "proteinG", "carbsG", "fatG", "sodiumMg", "waterMl"] });
    // Every day with meals up to yesterday falls into exactly one week, and nothing before the first meal is listed.
    expect(grouped.periods.rows.reduce((sum: number, row: any) => sum + row.daysWithMeals, 0)).toBe(9);
    expect(grouped.periods.rows.at(-1).from <= ago(10)).toBe(true);
    expect(grouped.periods.rows.at(-1).daysWithMeals).toBeGreaterThan(0);
    expect((await user.call<any>("get_nutrition_trends", { groupBy: "year", count: 3 })).periods.rows).toHaveLength(1);

    const past = await user.call<any>("get_nutrition_trends", { to: ago(5) });
    expect(past).toMatchObject({ completeThrough: ago(5), todaySoFar: null });
    await expect(user.call("get_nutrition_trends", { to: addDays(today, 1) })).rejects.toThrow(/is in the future/);
    await expect(user.call("get_nutrition_trends", { count: 4 })).rejects.toThrow(/count needs groupBy/);
    await expect(user.call("get_nutrition_trends", { groupBy: "year", count: 9 })).rejects.toThrow(/At most 5 years/);
  });

  it("get_meal_patterns: counts behind every pattern, and not enough data stated as such", async () => {
    const patterns = await user.call<any>("get_meal_patterns");
    expect(patterns).toMatchObject({ from: ago(30), to: ago(1), calendarDays: 30, daysWithMeals: 9, minDaysWithMeals: 7 });
    expect(patterns.mealTypes).toEqual([{ mealType: "lunch", days: 9, meals: 9, medianTime: "12:30" }, { mealType: "dinner", days: 2, meals: 2, medianTime: "19:30" }]);
    expect(patterns.patterns.map((entry: any) => entry.pattern)).toEqual(["breakfast", "large_lunch", "late_dinner", "weekend"]);
    // No breakfast in the window: nothing to compare.
    expect(patterns.patterns[0]).toMatchObject({ status: "not_enough_data", groups: [{ group: "with", days: 0, energyKcal: null }, { group: "without", days: 9, energyKcal: null }] });
    expect(patterns.weekdays.reduce((sum: number, entry: any) => sum + entry.days, 0)).toBe(9);
    expect(patterns.outliers.status).toBe("not_enough_data");
    expect(patterns).not.toHaveProperty("note");

    const short = await user.call<any>("get_meal_patterns", { days: 7, to: ago(8) });
    expect(short).toMatchObject({ from: ago(14), to: ago(8), daysWithMeals: 3 });
    expect(short.note).toMatch(/Only 3 of these 7 days have meals; patterns need at least 7/);
    expect(short.patterns.every((entry: any) => entry.status === "not_enough_data")).toBe(true);
    await expect(user.call("get_meal_patterns", { days: 3 })).rejects.toThrow();
  });

  it("the weekly summary resource carries the same figures as text", async () => {
    const read = await user.client.readResource({ uri: WEEKLY_SUMMARY_URI });
    const text = (read.contents[0] as { text: string }).text;
    expect(text).toContain(`Nutrition from ${ago(7)} to ${ago(1)}: 6 days with meals out of 7.`);
    expect(text).toContain("- Energy: 2,472 kcal a day over 6 days; budget 2,200 kcal; within the budget zone on 4 of 6 days, over on 2");
    expect(text).toContain("- Protein: 120.2 g a day over 6 days; target 100 g; reached on 6 of 6 days");
    expect(text).toContain("- Water: 2,500 ml a day over 1 day; target 2,000 ml; reached on 1 of 1 day");
    expect(text).toContain(`Weight: 71.6 kg on ${ago(1)}`);
    expect(text).toContain("Sodium was over its limit on 2 days.");
    expect(text).toMatch(/not dietary or medical advice\.$/);
    expect(text).not.toMatch(/alcohol/i);
  });

  it("hides alcohol everywhere while tracking is off, the overview's goal included, and shows it when on", async () => {
    const outputs = async () => [
      await user.call<any>("get_nutrition_digest", { period: "last_7_days" }),
      await user.call<any>("get_nutrition_trends", { groupBy: "month" }),
      await user.call<any>("get_meal_patterns"),
      (await user.call<any>("get_overview")).nutrition,
    ];
    const off = await outputs();
    for (const output of off) expect(JSON.stringify(output)).not.toMatch(/alcohol/i);
    expect(off[3].goals).toMatchObject({ energyKcal: 2200, sodiumMg: 2000 });

    await user.call("set_alcohol_tracking", { enabled: true });
    const [digest, trends, , overview] = await outputs();
    // One drink in the week; the other days with meals count as none against the limit of 0.
    expect(digest.rows.find((row: any) => row.key === "alcoholG")).toMatchObject({ kind: "limit", goal: 0, value: 2.3, daysCounted: 6, daysMet: 5, daysOver: 1 });
    expect(trends.metrics.find((metric: any) => metric.key === "alcoholG").windows[0]).toMatchObject({ average: 2.3, daysOver: 1 });
    expect(trends.periods.metrics).toContain("alcoholG");
    expect(overview.goals.alcoholG).toBe(0);
    const text = ((await user.client.readResource({ uri: WEEKLY_SUMMARY_URI })).contents[0] as { text: string }).text;
    expect(text).toContain("- Alcohol: 2.3 g a day over 6 days; limit 0 g; within the limit on 5 of 6 days, over on 1");
    await user.call("set_alcohol_tracking", { enabled: false });
  });

  it("serves the same trends and patterns to the web app, read-only", async () => {
    for (const path of ["/api/data/nutrition/insights/trends", "/api/data/nutrition/insights/patterns"]) expect((await t.app.request(path)).status, path).toBe(401);
    const trends = (await (await user.api("/api/data/nutrition/insights/trends?groupBy=month")).json()) as any;
    expect(trends).toMatchObject({ completeThrough: ago(1), periods: { groupBy: "month" } });
    expect(trends.metrics.find((metric: any) => metric.key === "energyKcal").windows[0]).toMatchObject({ average: 2472, daysCounted: 6 });
    expect(JSON.stringify(trends)).not.toMatch(/alcohol/i);
    expect((await user.api("/api/data/nutrition/insights/trends?groupBy=decade")).status).toBe(400);
    const patterns = (await (await user.api("/api/data/nutrition/insights/patterns")).json()) as any;
    expect(patterns).toMatchObject({ daysWithMeals: 9, calendarDays: 30 });
    expect((await user.api("/api/data/nutrition/insights/trends", { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("answers a user with nothing logged without inventing figures", async () => {
    const fresh = await assistant("insights-empty@example.com");
    const trends = await fresh.call<any>("get_nutrition_trends", { groupBy: "month" });
    expect(trends).toMatchObject({ metrics: [], todaySoFar: null, energyDays: null, logging: { currentStreakDays: 0, longestStreakDays: 0 }, periods: { rows: [] } });
    expect(trends.note).toMatch(/Nothing is logged/);
    expect(trends.periodsNote).toMatch(/No meal has been logged/);
    const digest = await fresh.call<any>("get_nutrition_digest", { period: "last_30_days" });
    expect(digest).toMatchObject({ daysWithMeals: 0, rows: [], weight: null, activeEnergy: null, highlights: [], hasGoals: false });
    expect(digest.note).toMatch(/No meal is logged from/);
    expect((await fresh.call<any>("get_meal_patterns")).note).toMatch(/Only 0 of these 30 days have meals/);
    const text = ((await fresh.client.readResource({ uri: WEEKLY_SUMMARY_URI })).contents[0] as { text: string }).text;
    expect(text).toContain("0 days with meals out of 7.");
  });

  it("refuses tools and the resource alike once assistant access is switched off", async () => {
    const closed = await assistant("insights-closed@example.com");
    await closed.api("/api/consents", { method: "POST", body: JSON.stringify({ category: "assistant_access", granted: false }) });
    // Switching it off withdraws the assistant's tokens, so it is turned away before any tool runs.
    for (const name of ["get_nutrition_trends", "get_meal_patterns", "get_nutrition_digest"]) await expect(closed.call(name)).rejects.toThrow(/invalid_token|unauthorized|401/i);
    await expect(closed.client.readResource({ uri: WEEKLY_SUMMARY_URI })).rejects.toThrow(/invalid_token|unauthorized|401/i);
  });
});
