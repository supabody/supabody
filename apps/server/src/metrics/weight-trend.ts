import { addDays } from "../ingest/time.js";

/**
 * Weight trend: a smoothed line through day-to-day weighings, its weekly rate,
 * and the figures of a window (latest, change, lowest, highest, distance to a
 * target). Pure functions over one value per local day, in kilograms.
 *
 * The smoothed line is an exponentially smoothed moving average with a factor
 * of 0.1 per day, the method published by John Walker in "The Hacker's Diet"
 * (fourmilab.ch/hackdiet, "Signal and noise"). Days without a weighing are not
 * invented: a gap of n days lets the old trend fade as n daily steps would.
 *
 * Everything here describes the readings. It does not judge them.
 */
export interface DayWeight {
  /** Local date, YYYY-MM-DD. */
  date: string;
  kg: number;
}

export interface TrendPoint extends DayWeight {
  trendKg: number;
}

export const TREND_SMOOTHING = 0.1;

/** The weekly rate looks at the trend over this many days up to the end date … */
export const RATE_WINDOW_DAYS = 21;
/** … and is given only when that stretch has at least this many days with a weighing … */
export const RATE_MIN_DAYS_WITH_READINGS = 4;
/** … that lie at least this many days apart, first to last. */
export const RATE_MIN_SPAN_DAYS = 10;

const DAY_MS = 86_400_000;
const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);

/** One value per day from several readings: the mean of each day's readings, oldest day first. */
export function dayMeans(readings: ReadonlyArray<DayWeight>): DayWeight[] {
  const byDay = new Map<string, { sum: number; count: number }>();
  for (const reading of readings) {
    const day = byDay.get(reading.date) ?? { sum: 0, count: 0 };
    day.sum += reading.kg;
    day.count += 1;
    byDay.set(reading.date, day);
  }
  return [...byDay].map(([date, { sum, count }]) => ({ date, kg: sum / count })).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Adds the smoothed trend to each day. `days` holds one value per date, oldest
 * first. The first day starts the trend at its own value.
 */
export function smoothWeights(days: ReadonlyArray<DayWeight>, smoothing: number = TREND_SMOOTHING): TrendPoint[] {
  const points: TrendPoint[] = [];
  let trend = 0;
  let previousDay = 0;
  for (const [index, day] of days.entries()) {
    const today = dayNumber(day.date);
    if (index === 0) trend = day.kg;
    else {
      // What is left of the old trend after the days since the last weighing.
      const kept = (1 - smoothing) ** Math.max(1, today - previousDay);
      trend = day.kg + kept * (trend - day.kg);
    }
    previousDay = today;
    points.push({ date: day.date, kg: day.kg, trendKg: trend });
  }
  return points;
}

/**
 * Change of the trend in kg per week, as the least-squares slope through the
 * trend on the days with a weighing in the three weeks up to `to`. Null when
 * those days are too few or too close together to say anything steady.
 */
export function weeklyRate(points: ReadonlyArray<TrendPoint>, to: string): number | null {
  const first = addDays(to, -(RATE_WINDOW_DAYS - 1));
  const recent = points.filter((point) => point.date >= first && point.date <= to);
  if (recent.length < RATE_MIN_DAYS_WITH_READINGS) return null;
  const xs = recent.map((point) => dayNumber(point.date));
  if (xs.at(-1)! - xs[0]! < RATE_MIN_SPAN_DAYS) return null;
  const meanX = xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const meanY = recent.reduce((sum, point) => sum + point.trendKg, 0) / recent.length;
  let covariance = 0;
  let variance = 0;
  for (const [index, point] of recent.entries()) {
    covariance += (xs[index]! - meanX) * (point.trendKg - meanY);
    variance += (xs[index]! - meanX) ** 2;
  }
  const perWeek = (covariance / variance) * 7;
  return Math.abs(perWeek) < 1e-12 ? 0 : perWeek;
}

export type TargetDirection = "lose" | "gain" | "reached";

export interface TargetProgress {
  targetKg: number;
  /** How far the latest reading is from the target; never negative. */
  remainingKg: number;
  direction: TargetDirection;
  /** Share of the way from the first reading on record to the target, 0–100; null when the first reading was already at the target. */
  progressPercent: number | null;
}

export interface WeightTrend {
  from: string;
  to: string;
  /** Days with a weighing inside the window. */
  daysWithReadings: number;
  latest: DayWeight | null;
  /** The smoothed trend on the day of the latest reading. */
  trendKg: number | null;
  weeklyRateKg: number | null;
  /** Latest reading in the window minus the first one in it. */
  change: { kg: number; from: DayWeight } | null;
  min: DayWeight | null;
  max: DayWeight | null;
  /** The first reading on record, when it is older than the window, and the trend's change since. */
  sinceFirst: { first: DayWeight; trendChangeKg: number } | null;
  target: TargetProgress | null;
  /** The days in the window with their trend, oldest first. */
  points: TrendPoint[];
}

/** Readings closer to the target than this count as having reached it (scales rarely resolve less). */
const TARGET_TOLERANCE_KG = 0.05;

/**
 * The figures of one window. `days` is the whole history (one value per date,
 * oldest first): the trend is run from the first reading ever, so it has
 * settled by the first day shown. `from` null means all history.
 * `targetKg` is passed in; this module does not know where targets are kept.
 */
export function weightTrend(days: ReadonlyArray<DayWeight>, options: { from: string | null; to: string; targetKg?: number | null }): WeightTrend {
  const history = smoothWeights(days.filter((day) => day.date <= options.to));
  const from = options.from ?? history[0]?.date ?? options.to;
  const points = history.filter((point) => point.date >= from);
  const first = points[0];
  const last = points.at(-1);
  const origin = history[0];
  const base = { from, to: options.to, daysWithReadings: points.length, points };
  if (!first || !last || !origin) return { ...base, latest: null, trendKg: null, weeklyRateKg: null, change: null, min: null, max: null, sinceFirst: null, target: null };

  const pick = ({ date, kg }: DayWeight): DayWeight => ({ date, kg });
  let min = first;
  let max = first;
  for (const point of points) {
    if (point.kg < min.kg) min = point;
    if (point.kg > max.kg) max = point;
  }
  let target: TargetProgress | null = null;
  const targetKg = options.targetKg ?? null;
  if (targetKg !== null && targetKg > 0) {
    const gap = last.kg - targetKg;
    const reached = Math.abs(gap) < TARGET_TOLERANCE_KG;
    const whole = origin.kg - targetKg;
    const done = Math.abs(whole) < TARGET_TOLERANCE_KG ? null : ((origin.kg - last.kg) / whole) * 100;
    target = {
      targetKg,
      remainingKg: reached ? 0 : Math.abs(gap),
      direction: reached ? "reached" : gap > 0 ? "lose" : "gain",
      progressPercent: done === null ? null : reached ? 100 : Math.min(100, Math.max(0, done)),
    };
  }
  return {
    ...base,
    latest: pick(last),
    trendKg: last.trendKg,
    weeklyRateKg: weeklyRate(history, options.to),
    change: points.length > 1 ? { kg: last.kg - first.kg, from: pick(first) } : null,
    min: pick(min),
    max: pick(max),
    sinceFirst: origin.date < from ? { first: pick(origin), trendChangeKg: last.trendKg - origin.kg } : null,
    target,
    points,
  };
}

/** The Monday of the week a local date falls in. */
export function weekStart(date: string): string {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

export interface TrendBucket {
  /** The Monday of the week, or the first day of the month. */
  start: string;
  /** Mean of the bucket's daily values. */
  kg: number;
  /** The trend at the bucket's last weighing. */
  trendKg: number;
  daysWithReadings: number;
}

/** Groups points into weeks (from Monday) or calendar months, for long windows. Periods without a weighing are left out. */
export function bucketTrend(points: ReadonlyArray<TrendPoint>, by: "week" | "month"): TrendBucket[] {
  const buckets = new Map<string, { sum: number; count: number; trendKg: number }>();
  for (const point of points) {
    const start = by === "week" ? weekStart(point.date) : `${point.date.slice(0, 7)}-01`;
    const bucket = buckets.get(start) ?? { sum: 0, count: 0, trendKg: point.trendKg };
    bucket.sum += point.kg;
    bucket.count += 1;
    // Points arrive oldest first, so the last one seen is the bucket's latest.
    bucket.trendKg = point.trendKg;
    buckets.set(start, bucket);
  }
  return [...buckets].map(([start, bucket]) => ({ start, kg: bucket.sum / bucket.count, trendKg: bucket.trendKg, daysWithReadings: bucket.count }));
}
