import { HEADLINE_NUTRIENTS, type HeadlineNutrient, type MealType } from "./nutrition.js";
import type { DailyGoalKey, GoalKind, GoalStatus } from "./nutrition-rules.js";

/**
 * Shapes of the nutrition analytics: trends, per-period averages, meal patterns and
 * the digest of one period. The server computes them (read/nutrition-trends.ts,
 * read/nutrition-digest.ts); the assistant's tools, the web app and later the in-chat
 * widgets all receive exactly these shapes, so a widget can draw from a tool result
 * without asking again.
 *
 * Rules that hold everywhere here:
 * - Numbers, not sentences. Dates are local dates (YYYY-MM-DD) in the user's time zone.
 * - Null or absent = not recorded; it never stands for zero.
 * - An average is over the days that count for that nutrient, and says how many.
 * - Alcohol is absent altogether while alcohol tracking is off.
 */

/** What the analytics report on: the headline nutrients and water. */
export type InsightMetric = HeadlineNutrient | "waterMl";
export type InsightUnit = "kcal" | "g" | "mg" | "ml";
export const INSIGHT_METRICS: ReadonlyArray<{ key: InsightMetric; label: string; unit: InsightUnit }> = [...HEADLINE_NUTRIENTS, { key: "waterMl", label: "Water", unit: "ml" }];

export const TREND_WINDOWS = [7, 14, 30] as const;
export type TrendWindow = (typeof TREND_WINDOWS)[number];
export const TREND_GROUPINGS = ["week", "month", "quarter", "year"] as const;
export type TrendGrouping = (typeof TREND_GROUPINGS)[number];
/** Periods returned per grouping when none is asked for, and the most that can be asked for. */
export const PERIOD_COUNTS: Record<TrendGrouping, { default: number; max: number }> = {
  week: { default: 13, max: 26 },
  month: { default: 12, max: 24 },
  quarter: { default: 8, max: 12 },
  year: { default: 5, max: 5 },
};

/**
 * A day's energy counts as "within" the energy budget from this share of it up to the
 * budget itself. Below it the day is "under", above the budget "over". The three are
 * descriptions of where the day landed, nothing more.
 */
export const ENERGY_ZONE_FLOOR = 0.9;

export interface DayValue {
  date: string;
  value: number;
}

/** One nutrient over one trailing window. */
export interface WindowStats {
  days: TrendWindow;
  /** Mean per day over the days that count; null when none does. */
  average: number | null;
  /** Days the average rests on: days with meals where the nutrient's total is whole (for water: days with water logged). */
  daysCounted: number;
  /** Sample standard deviation of those days; null with fewer than two. */
  stdDev: number | null;
  /** With a goal in force: days counted that had one, and how they landed. Absent without a goal. */
  daysJudged?: number;
  /** Target reached, limit not passed, or energy within the budget zone. */
  daysMet?: number;
  /** Limits and the energy budget only. */
  daysOver?: number;
}

export interface MetricTrend {
  key: InsightMetric;
  unit: InsightUnit;
  /** How the goal is read; null when no goal was in force on the last day. */
  kind: GoalKind | null;
  /** The goal in force on the last complete day. */
  goal: number | null;
  /** True when the goal differed between days of the 30-day window; every day is judged against its own. */
  goalChanged?: true;
  windows: WindowStats[];
  /** Highest and lowest counted day of the 30-day window. */
  highest: DayValue | null;
  lowest: DayValue | null;
  /** With a goal: consecutive days up to the last complete day on which it was met. */
  metStreakDays?: number;
}

export interface NutritionTrends {
  /** The last day asked for. */
  to: string;
  today: string;
  /** The last day the figures cover. The day before `to` when `to` is today: a day still running is not averaged. */
  completeThrough: string;
  /** Today's totals so far when `to` is today and something is logged; never part of any average. */
  todaySoFar: ({ meals: number } & Partial<Record<InsightMetric, number>>) | null;
  /** The trailing windows, each ending on `completeThrough`. */
  windows: Array<{ days: TrendWindow; from: string; to: string; daysWithMeals: number; daysWithWater: number }>;
  /** Days in a row with at least one meal. `current` ends today or, when today has no meal yet, yesterday. */
  logging: { currentStreakDays: number; longestStreakDays: number; lookbackDays: number };
  /** One entry per nutrient that has a figure or a goal in the 30-day window. */
  metrics: MetricTrend[];
  /** With an energy budget: the counted days nearest to and furthest from it in the 30-day window. */
  energyDays: { closestToGoal: DayValue & { goal: number }; furthestFromGoal: DayValue & { goal: number } } | null;
  /** True when exercise energy was counted against intake on some day: goals for energy are judged on intake minus that. */
  energyJudgedNet: boolean;
  /** Per-day values of the 30-day window, oldest first, for charts. `values[key][i]` belongs to `dates[i]`; null = does not count. */
  series?: { dates: string[]; meals: number[]; values: Partial<Record<InsightMetric, Array<number | null>>>; energyGoal?: Array<number | null> };
  /** Present when a grouping was asked for. */
  periods?: PeriodAverages;
}

export interface PeriodRow {
  /** Monday of the week (YYYY-MM-DD), YYYY-MM, YYYY-Qn or YYYY. */
  key: string;
  from: string;
  /** The period's last calendar day, even when it has not come yet. */
  to: string;
  /** Complete days of the period so far. */
  calendarDays: number;
  /** True when the period has not ended. */
  partial: boolean;
  daysWithMeals: number;
  /** Mean per day with meals. A nutrient is absent when no day counts for it. */
  average: Partial<Record<InsightMetric, number>>;
  /** Days each average rests on. */
  daysCounted: Partial<Record<InsightMetric, number>>;
  /** The goals in force on the period's last complete day; null when none. */
  goals: Partial<Record<DailyGoalKey, number>> | null;
  /** True when goals differed between days of the period; each day is judged against its own. */
  goalsChanged: boolean;
  /** Per goal: days judged and how they landed. */
  judged: Partial<Record<DailyGoalKey, { days: number; met: number; over?: number }>>;
  /** Days with meals on which every goal that could be judged was met; null when no goal applied. */
  daysAllMet: number | null;
  /** Days with meals under half the energy budget, which often means a partly logged day. They stay in the averages. Null without an energy budget. */
  daysUnderHalfEnergyGoal: number | null;
}

export interface PeriodAverages {
  groupBy: TrendGrouping;
  /** Which nutrients the rows carry: energy, protein, carbohydrate, fat, and any other with a goal. */
  metrics: InsightMetric[];
  /** Newest first. Periods before the first meal ever logged are left out; empty periods after it are kept. */
  rows: PeriodRow[];
}

export const PATTERN_KINDS = ["breakfast", "large_lunch", "late_dinner", "weekend"] as const;
export type PatternKind = (typeof PATTERN_KINDS)[number];

export interface PatternGroup {
  /** breakfast: with | without. large_lunch: large | other. late_dinner: late | earlier. weekend: weekend | weekday. */
  group: string;
  days: number;
  /** Mean energy of the group's days. */
  energyKcal: number | null;
  /** Mean protein over the group's days with a whole protein total. */
  proteinG: number | null;
  proteinDays: number;
}

export interface MealPattern {
  pattern: PatternKind;
  /** not_enough_data: a group has fewer days than `minDaysPerGroup`, so no comparison is made. */
  status: "ok" | "not_enough_data";
  minDaysPerGroup: number;
  /** Always the two groups with their day counts; the means are null while there is not enough data. */
  groups: [PatternGroup, PatternGroup];
  /** First group minus second group; only when status is ok. */
  energyDifferenceKcal?: number;
  /** large_lunch: the energy a lunch needs to count as large (1.25 × the user's median lunch). late_dinner: the local hour from which a dinner counts as late. */
  threshold?: { energyKcal?: number; fromHour?: number };
}

export interface MealPatterns {
  from: string;
  to: string;
  calendarDays: number;
  daysWithMeals: number;
  /** Days with meals needed before any pattern is worked out. */
  minDaysWithMeals: number;
  /** How often each kind of meal appears, in the order of a day; kinds never logged are absent. */
  mealTypes: Array<{ mealType: MealType; days: number; meals: number; medianTime: string }>;
  /** Mean energy per weekday, Monday (1) to Sunday (7). */
  weekdays: Array<{ weekday: number; days: number; energyKcal: number | null }>;
  patterns: MealPattern[];
  /** Days more than two standard deviations from the mean energy, furthest first, at most five. */
  outliers: { status: "ok" | "not_enough_data"; minDaysWithMeals: number; meanKcal: number | null; stdDevKcal: number | null; days: Array<DayValue & { differenceKcal: number }> };
}

export const DIGEST_PERIODS = ["yesterday", "today", "last_7_days", "last_30_days"] as const;
export type DigestPeriod = (typeof DIGEST_PERIODS)[number];
/** steady: the change is small. unclear: the averages differ but the days do not move one way. too_few_days: fewer than three days on either side. */
export type DigestTrend = "rising" | "falling" | "steady" | "unclear" | "too_few_days";

export interface DigestRow {
  key: InsightMetric;
  unit: InsightUnit;
  kind: GoalKind | null;
  /** The day's total, or for a range the mean per day that counts. */
  value: number | null;
  /** Range: days the mean rests on. Day: 1 or 0. */
  daysCounted: number;
  /** The goal in force on the period's last day. */
  goal: number | null;
  /** Day only, with a goal: as in get_goal_progress. */
  status?: GoalStatus;
  remaining?: number;
  over?: number;
  /** Day only: some items lack the figure, so the value is a lower bound. */
  incomplete?: true;
  /** Range only, with a goal. */
  daysJudged?: number;
  daysMet?: number;
  daysOver?: number;
  /** The same figure for the period before (for today: yesterday up to the same time of day). */
  previous: number | null;
  previousDays: number;
  /** Range: this period against the one before. Day: the 7 days up to it against the 7 before. */
  trend: DigestTrend;
}

export interface DigestMeal {
  id: string;
  /** Local time, HH:MM. */
  time: string;
  mealType: MealType;
  name: string;
  energyKcal: number | null;
  proteinG: number | null;
  carbsG: number | null;
  fatG: number | null;
}

export interface DigestDay {
  date: string;
  meals: number;
  energyKcal: number | null;
  energyGoal: number | null;
  /** over | within | under against the energy budget; null without a budget or without meals. */
  energyZone: "over" | "within" | "under" | null;
  waterMl: number | null;
  /** Goals met out of those that could be judged that day. */
  goalsMet: number;
  goalsJudged: number;
}

export type DigestHighlight =
  /** The food that supplied most of a nutrient whose limit was passed. */
  | { code: "largest_source"; key: InsightMetric; unit: InsightUnit; name: string; amount: number; times: number; sharePercent: number; daysOver: number | null; text: string }
  /** The food that supplied most of the period's sugar. */
  | { code: "sugar_source"; name: string; amount: number; times: number; sharePercent: number; text: string }
  /** Days in a row with energy within the budget zone, up to the last complete day. */
  | { code: "energy_streak"; days: number; text: string }
  /** Range only: days of the period with no meal logged. */
  | { code: "logging_gaps"; days: number; text: string }
  /** Every goal that could be judged was met (day) or met on at least 7 days in 10 (range). */
  | { code: "all_goals_met"; goals: number; text: string };

export interface DigestWeight {
  /** The window the figures cover: 7d for a day or the last 7 days, 30d for the last 30. */
  range: "7d" | "30d";
  daysWithReadings: number;
  latest: { date: string; kg: number } | null;
  trendKg: number | null;
  weeklyRateKg: number | null;
  change: { kg: number; from: { date: string; kg: number } } | null;
  targetKg: number | null;
  remainingKg: number | null;
}

export interface NutritionDigest {
  period: DigestPeriod;
  mode: "day" | "range";
  from: string;
  to: string;
  /** Today only: the local time (HH:MM) the figures were read. */
  asOf: string | null;
  calendarDays: number;
  daysWithMeals: number;
  /** Range only: fewer than 6 days in 10 have meals, so the figures describe few days. */
  sparse: boolean;
  hasGoals: boolean;
  comparedWith: { from: string; to: string; daysWithMeals: number; upTo?: string };
  /** One row per nutrient with a figure or a goal, and water. */
  rows: DigestRow[];
  /** Energy burned in exercise over the period and the part counted against intake; null without activity data. */
  activeEnergy: { days: number; burnedKcal: number; countedKcal: number } | null;
  /** Day only: energy eaten minus the counted active energy. */
  netEnergyKcal: number | null;
  weight: DigestWeight | null;
  /** Day only: the day's meals, earliest first. */
  meals?: DigestMeal[];
  mealsNotShown?: number;
  /** Range only, with meals. */
  habits?: {
    mealsPerDay: number;
    /** Median local time per kind of meal logged at least three times. */
    typicalTimes: Array<{ mealType: MealType; time: string; meals: number }>;
    /** The meals that supplied the most energy, by name. */
    topMeals: Array<{ name: string; times: number; energyKcal: number }>;
  };
  /** Range only: one entry per calendar day, oldest first. */
  days?: DigestDay[];
  /** At most three, drawn only from what the user logged. */
  highlights: DigestHighlight[];
}
