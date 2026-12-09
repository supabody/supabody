import type { GoalLineView } from "./format.js";

/**
 * The parts of tool results the widgets read where the server has no exported type for
 * them. Everything is optional: a widget checks what it uses and shows the rest as
 * "not recorded". The analytics results (trends, digest) use the types from
 * `@supabody/shared` directly.
 */

export type Figures = Record<string, number | undefined>;

/** A day's or a meal's totals as the nutrition tools present them. */
export interface TotalsView {
  totals?: Figures;
  /** Nutrients that some items lack: the total is a lower bound. */
  incomplete?: string[];
  /** Alcohol in drinks, present only while the user tracks alcohol. */
  alcohol?: string;
  waterMl?: number;
}

export interface SummaryDay extends TotalsView {
  date: string;
  meals?: number;
  activeEnergy?: { burnedKcal?: number; countedKcal?: number };
  netEnergyKcal?: number;
}

/** get_nutrition_summary */
export interface SummaryResult {
  from: string;
  to: string;
  days: SummaryDay[];
  daysWithMeals?: number;
  averagePerDayWithMeals?: Figures;
  averageDaysCounted?: Record<string, number>;
  goals?: (Figures & { effectiveFrom?: string }) | null;
  goalProgress?: ({ date?: string } & Record<string, GoalLineView | string | undefined>) | null;
}

export interface MealItemView {
  name?: string;
  quantity?: number;
  unit?: string;
  nutrients?: Figures;
}

/** log_meal and update_meal */
export interface MealSavedResult {
  saved?: boolean;
  deduplicated?: boolean;
  meal: TotalsView & { date?: string; localTime?: string; mealType?: string; name?: string; note?: string; items?: MealItemView[]; totalsOnly?: boolean };
  daySoFar?: TotalsView & { date?: string; meals?: number };
  notMeasured?: string[];
}

/** get_goal_progress */
export interface GoalProgressResult {
  date: string;
  meals?: number;
  goalsFrom?: string;
  progress: Record<string, GoalLineView> | null;
  activeEnergy?: { burnedKcal?: number; countedKcal?: number };
  netEnergyKcal?: number;
  weight?: { latestKg?: number; measuredOn?: string; targetKg?: number; targetMinusLatestKg?: number };
}

export interface WeightPoint {
  date: string;
  kg: number | null;
  trendKg: number | null;
  daysWithReadings?: number;
}

/** get_weight_trend */
export interface WeightTrendResult {
  range: string;
  from: string;
  to: string;
  daysWithReadings: number;
  latest: { date: string; kg: number } | null;
  trendKg: number | null;
  weeklyRateKg: number | null;
  change: { kg: number; from: { date: string; kg: number } } | null;
  min: { date: string; kg: number } | null;
  max: { date: string; kg: number } | null;
  sinceFirst?: { first: { date: string; kg: number }; trendChangeKg: number } | null;
  target: { targetKg: number; remainingKg: number; direction?: string; progressPercent: number | null } | null;
  preferredUnit?: string;
  seriesBy?: string;
  series?: WeightPoint[];
}

/** A planned meal as get_meal_plan and plan_meal present it. */
export interface PlannedMealView extends TotalsView {
  id?: string;
  date: string;
  /** Local "HH:MM"; absent for sometime that day. */
  localTime?: string;
  mealType?: string;
  name?: string;
  state?: "planned" | "logged" | "missed";
  items?: Array<{ name?: string; quantity?: number; unit?: string }>;
  totalsOnly?: boolean;
  note?: string;
}

/** get_meal_plan and plan_meal */
export interface MealPlanResult {
  today?: string;
  from?: string;
  to?: string;
  saved?: boolean;
  deduplicated?: boolean;
  days: Array<{ date: string; meals?: PlannedMealView[]; projection?: TotalsView & { meals?: number; goals?: Record<string, GoalLineView> } }>;
  missed?: PlannedMealView[];
  notes?: string[];
}
