import type { GoalStatus, LengthUnit, MealType, NutrientValues, WeightUnit } from "@supabody/shared";
import { request } from "./api.js";

/** Shapes of the read-only history routes (/api/data/nutrition/history/* and /api/data/body/history/*). */

export interface CalendarDay {
  date: string;
  meals: number;
  /** Null when no meal was logged or none carried an energy figure. */
  energyKcal: number | null;
  energyIncomplete: boolean;
  waterMl: number | null;
  energyGoal: { kcal: number; status: GoalStatus } | null;
  goals: { set: number; met: number; notMet: number; notJudged: number } | null;
}
export interface HistoryCalendar {
  from: string;
  to: string;
  today: string;
  days: CalendarDay[];
}

export interface SavedMealView {
  id: string;
  name: string;
  mealType: MealType | null;
  note: string | null;
  itemised: boolean;
  perServing: NutrientValues;
  incomplete: string[];
  items: Array<{ name: string; quantity: number | null; unit: string | null; energyKcal: number | null; proteinG: number | null; carbsG: number | null; fatG: number | null }>;
}
export interface OwnFoodView {
  id: string;
  name: string;
  brand: string | null;
  servingQuantity: number;
  servingUnit: string;
  nutrients: NutrientValues;
}
export interface FoodLibrary {
  alcoholTracking: boolean;
  savedMeals: SavedMealView[];
  foods: OwnFoodView[];
}

export interface HistorySearch {
  query: string;
  days: number;
  today: string;
  from: string;
  truncated: boolean;
  meals: Array<{
    id: string;
    date: string;
    localTime: string;
    label: string | null;
    mealType: MealType;
    energyKcal: number | null;
    proteinG: number | null;
    carbsG: number | null;
    fatG: number | null;
    matchedItems: string[];
  }>;
  variations: Array<{ label: string; count: number; lastDate: string; typicalEnergyKcal: number | null }>;
  savedMeals: SavedMealView[];
  foods: OwnFoodView[];
}

export interface TapeHistory {
  from: string;
  to: string;
  preferredUnit: LengthUnit;
  sites: Array<{ code: string; label: string; entries: Array<{ date: string; cm: number }> }>;
}
export interface WeightReadings {
  from: string;
  to: string;
  preferredUnit: WeightUnit;
  truncated: boolean;
  readings: Array<{ date: string; localTime: string; kg: number; note: string | null; source: string }>;
}
export interface ActiveEnergyHistory {
  from: string;
  to: string;
  activityCredit: { percent: number; since: string | null };
  days: Array<{ date: string; burnedKcal: number; countedKcal: number; creditPercent: number; source: string }>;
}

export const historyApi = {
  calendar: (from: string, to: string) => request<HistoryCalendar>(`/api/data/nutrition/history/calendar?from=${from}&to=${to}`),
  search: (query: string) => request<HistorySearch>(`/api/data/nutrition/history/search?q=${encodeURIComponent(query)}`),
  library: () => request<FoodLibrary>("/api/data/nutrition/history/library"),
  tape: (days: number) => request<TapeHistory>(`/api/data/body/history/tape?days=${days}`),
  weights: (days: number) => request<WeightReadings>(`/api/data/body/history/weights?days=${days}`),
  activeEnergy: (days: number) => request<ActiveEnergyHistory>(`/api/data/body/history/active-energy?days=${days}`),
};
