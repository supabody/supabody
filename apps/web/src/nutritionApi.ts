import type { AlcoholUnit, GoalLine, HeadlineNutrient, MealNutrientSources, MealType, NutrientSources, NutrientValues, NutritionGoalValues } from "@dynadash/shared";

/** Shapes of the read-only nutrition routes (/api/data/nutrition/*). */
export interface NutritionGoals extends NutritionGoalValues {
  effectiveFrom: string;
}
export interface MealItem {
  id: string;
  name: string;
  quantity: number | null;
  unit: string | null;
  foodSource: "open_food_facts" | "usda" | "user_food" | null;
  nutrients: NutrientValues;
  /** Where each figure came from; null on items stored before sources were kept. */
  nutrientSources: NutrientSources | null;
}
export interface Meal {
  id: string;
  name: string | null;
  at: string;
  utcOffsetSeconds: number;
  mealType: MealType;
  note: string | null;
  itemised: boolean;
  items: MealItem[];
  totals: NutrientValues;
  incomplete: HeadlineNutrient[];
  /** Sources per nutrient, rolled up from the items. */
  sources: MealNutrientSources;
}
export interface WaterEntry {
  id: string;
  at: string;
  utcOffsetSeconds: number;
  volumeMl: number;
}
export interface NutritionDay {
  date: string;
  meals: number;
  totals: NutrientValues;
  /** Nutrients that some items lack, so the total undercounts. */
  incomplete: HeadlineNutrient[];
  waterMl: number | null;
  goals: NutritionGoals | null;
}
export interface AlcoholSetting {
  tracking: boolean;
  unit: AlcoholUnit;
}
export interface WeightProgress {
  latestKg: number | null;
  measuredOn: string | null;
  targetKg: number | null;
  differenceKg: number | null;
}
export interface NutritionDayView {
  /** While tracking is off the server sends no alcohol figures at all. */
  alcohol: AlcoholSetting;
  /** The day judged against each goal that is set. */
  progress: GoalLine[];
  weight: WeightProgress | null;
  /** Energy burned in exercise and the part counted against intake; null without activity data. */
  activeEnergy: { burnedKcal: number; countedKcal: number; creditPercent: number } | null;
  netEnergyKcal: number | null;
  date: string;
  today: string;
  latestEntryDate: string | null;
  meals: Meal[];
  water: WaterEntry[];
  day: NutritionDay | null;
  goals: NutritionGoals | null;
}
export interface NutritionTrend {
  alcohol: AlcoholSetting;
  from: string;
  to: string;
  today: string;
  days: NutritionDay[];
}
