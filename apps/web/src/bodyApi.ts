import type { LengthUnit, WeightUnit } from "@supabody/shared";
import { request } from "./api.js";

export type TrendRange = "7d" | "30d" | "90d" | "1y" | "all";

interface DayWeight {
  date: string;
  kg: number;
}

/** GET /api/data/body/weight-trend. Weights are in kilograms; preferredUnit is what to show. */
export interface WeightTrendView {
  range: TrendRange;
  from: string;
  to: string;
  daysWithReadings: number;
  latest: DayWeight | null;
  trendKg: number | null;
  weeklyRateKg: number | null;
  change: { kg: number; from: DayWeight } | null;
  min: DayWeight | null;
  max: DayWeight | null;
  sinceFirst: { first: DayWeight; trendChangeKg: number } | null;
  target: { targetKg: number; remainingKg: number; direction: "lose" | "gain" | "reached"; progressPercent: number | null } | null;
  seriesBy: "day" | "week" | "month";
  series: Array<DayWeight & { trendKg: number; daysWithReadings?: number }>;
  preferredUnit: WeightUnit;
}

/** GET /api/data/body/measurements. Lengths are in centimetres. */
export interface TapeMeasurementsView {
  from: string;
  to: string;
  preferredUnit: LengthUnit;
  sites: Array<{ code: string; label: string; latest: { date: string; cm: number }; earliest: { date: string; cm: number } | null; daysMeasured: number }>;
}

export const bodyApi = {
  weightTrend: (range: TrendRange) => request<WeightTrendView>(`/api/data/body/weight-trend?range=${range}`),
  measurements: () => request<TapeMeasurementsView>("/api/data/body/measurements"),
};
