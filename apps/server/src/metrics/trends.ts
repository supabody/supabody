import { addDays } from "../ingest/time.js";

/**
 * Baselines for per-day values (resting heart rate, HRV, sleep, weight, …).
 *
 * For a given day, the recent average is the mean of the days with a value in
 * the last `recentDays` days. The baseline is the mean of the days with a value
 * in the `baselineDays` days before that window, so a recent shift does not move
 * its own yardstick. The usual range is the baseline mean plus and minus one
 * standard deviation of those daily values. Days without a value are skipped,
 * never counted as zero.
 *
 * The result describes how recent days compare with the person's own earlier
 * days. It says nothing about what a value should be.
 */
export interface TrendOptions {
  recentDays: number;
  baselineDays: number;
  /** Days with a value needed in the recent window before a status is given. */
  minRecent: number;
  /** Days with a value needed in the baseline window before a baseline is given. */
  minBaseline: number;
}

export const DEFAULT_TREND_OPTIONS: TrendOptions = { recentDays: 7, baselineDays: 28, minRecent: 3, minBaseline: 10 };

export type TrendStatus = "within_usual_range" | "above_usual_range" | "below_usual_range" | "not_enough_data";

export interface Trend {
  recentAvg: number | null;
  /** Days with a value in the recent window. */
  recentCount: number;
  baselineAvg: number | null;
  baselineCount: number;
  /** Usual range: baseline mean ± one standard deviation. */
  usualLow: number | null;
  usualHigh: number | null;
  /** Recent average minus baseline. */
  delta: number | null;
  deltaPct: number | null;
  status: TrendStatus;
}

function window(values: ReadonlyMap<string, number>, lastDate: string, days: number): number[] {
  const found: number[] = [];
  for (let i = 0; i < days; i++) {
    const value = values.get(addDays(lastDate, -i));
    if (value !== undefined) found.push(value);
  }
  return found;
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

/** How the days up to and including `date` compare with the baseline before them. */
export function trendOn(values: ReadonlyMap<string, number>, date: string, options: TrendOptions = DEFAULT_TREND_OPTIONS): Trend {
  const recent = window(values, date, options.recentDays);
  const baseline = window(values, addDays(date, -options.recentDays), options.baselineDays);
  const recentAvg = recent.length ? mean(recent) : null;
  const hasBaseline = baseline.length >= Math.max(2, options.minBaseline);
  const baselineAvg = hasBaseline ? mean(baseline) : null;
  let usualLow: number | null = null;
  let usualHigh: number | null = null;
  if (baselineAvg !== null) {
    const sd = Math.sqrt(baseline.reduce((sum, value) => sum + (value - baselineAvg) ** 2, 0) / (baseline.length - 1));
    usualLow = baselineAvg - sd;
    usualHigh = baselineAvg + sd;
  }
  const delta = recentAvg !== null && baselineAvg !== null ? recentAvg - baselineAvg : null;
  let status: TrendStatus = "not_enough_data";
  if (recentAvg !== null && usualLow !== null && usualHigh !== null && recent.length >= options.minRecent) {
    // A hair of tolerance so a value on the edge is not pushed out by floating-point noise.
    const tolerance = 1e-9 * Math.max(1, Math.abs(recentAvg));
    status = recentAvg > usualHigh + tolerance ? "above_usual_range" : recentAvg < usualLow - tolerance ? "below_usual_range" : "within_usual_range";
  }
  return {
    recentAvg,
    recentCount: recent.length,
    baselineAvg,
    baselineCount: baseline.length,
    usualLow,
    usualHigh,
    delta,
    deltaPct: delta !== null && baselineAvg ? (delta / Math.abs(baselineAvg)) * 100 : null,
    status,
  };
}

export interface TrendDay {
  date: string;
  /** The day's own value; null when there was none. */
  value: number | null;
  recentAvg: number | null;
  usualLow: number | null;
  usualHigh: number | null;
}

/** One row per calendar day from `from` to `to`, for charts: the value, its rolling average and the usual range on that day. */
export function trendSeries(values: ReadonlyMap<string, number>, from: string, to: string, options: TrendOptions = DEFAULT_TREND_OPTIONS): TrendDay[] {
  const days: TrendDay[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const trend = trendOn(values, date, options);
    days.push({
      date,
      value: values.get(date) ?? null,
      // An average of one or two days is just those days again; show the line only once it averages something.
      recentAvg: trend.recentCount >= options.minRecent ? trend.recentAvg : null,
      usualLow: trend.usualLow,
      usualHigh: trend.usualHigh,
    });
  }
  return days;
}
