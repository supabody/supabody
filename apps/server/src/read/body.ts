import { TAPE_SITES, metricByCode, metricById } from "@dynadash/shared";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activityCredit, dataSources, events, samples, workoutDetails } from "../db/schema/index.js";
import { addDays, localDateAtOffset } from "../ingest/time.js";
import { type DayWeight, type WeightTrend, bucketTrend, weightTrend } from "../metrics/weight-trend.js";
import { getDailyMetrics } from "./health.js";

const DAY_MS = 86_400_000;
const round = (value: number, digits: number) => Number(value.toFixed(digits));
const kg = (value: number) => round(value, 2);

/* ---------- weight trend ---------- */

export const TREND_RANGES = ["7d", "30d", "90d", "1y", "all"] as const;
export type TrendRange = (typeof TREND_RANGES)[number];
const RANGE_DAYS: Record<Exclude<TrendRange, "all">, number> = { "7d": 7, "30d": 30, "90d": 90, "1y": 365 };

/**
 * One weight per local day over the whole history up to `to`: the mean of the
 * day's readings from the best-ranked source (source priority), so a scale and
 * a hand-entered value on the same day are not mixed.
 */
export async function dailyWeights(db: Db, userId: string, to: string): Promise<DayWeight[]> {
  const days = (await getDailyMetrics(db, userId, ["weight"], "1900-01-01", to)).weight ?? [];
  return days.map((day) => ({ date: day.date, kg: day.avg ?? day.value }));
}

/**
 * The weight trend of a window ending on `to`. The target weight is an input:
 * pass what `targetWeightKg` (read/target-weight.ts) returns, or null.
 */
export async function getWeightTrend(db: Db, userId: string, options: { range: TrendRange; to: string; targetKg: number | null }): Promise<WeightTrend> {
  const from = options.range === "all" ? null : addDays(options.to, -(RANGE_DAYS[options.range] - 1));
  return weightTrend(await dailyWeights(db, userId, options.to), { from, to: options.to, targetKg: options.targetKg });
}

/** The trend as tools and the dashboard return it: kilograms rounded to 10 g, and the series only when asked for. */
export function presentWeightTrend(trend: WeightTrend, range: TrendRange, withSeries: boolean) {
  const day = (value: DayWeight | null) => (value ? { date: value.date, kg: kg(value.kg) } : null);
  const spanDays = trend.points.length ? (Date.parse(`${trend.to}T00:00:00Z`) - Date.parse(`${trend.points[0]!.date}T00:00:00Z`)) / DAY_MS + 1 : 0;
  // Long windows are shown per week or month so the series stays small.
  const bucket = spanDays <= 92 ? "day" : spanDays <= 740 ? "week" : "month";
  const series =
    bucket === "day"
      ? trend.points.map((point) => ({ date: point.date, kg: kg(point.kg), trendKg: kg(point.trendKg) }))
      : bucketTrend(trend.points, bucket).map((item) => ({ date: item.start, kg: kg(item.kg), trendKg: kg(item.trendKg), daysWithReadings: item.daysWithReadings }));
  return {
    range,
    from: trend.from,
    to: trend.to,
    unit: "kg" as const,
    daysWithReadings: trend.daysWithReadings,
    latest: day(trend.latest),
    trendKg: trend.trendKg === null ? null : kg(trend.trendKg),
    weeklyRateKg: trend.weeklyRateKg === null ? null : kg(trend.weeklyRateKg),
    change: trend.change ? { kg: kg(trend.change.kg), from: day(trend.change.from)! } : null,
    min: day(trend.min),
    max: day(trend.max),
    sinceFirst: trend.sinceFirst ? { first: day(trend.sinceFirst.first)!, trendChangeKg: kg(trend.sinceFirst.trendChangeKg) } : null,
    target: trend.target
      ? { targetKg: kg(trend.target.targetKg), remainingKg: kg(trend.target.remainingKg), direction: trend.target.direction, progressPercent: trend.target.progressPercent === null ? null : Math.round(trend.target.progressPercent) }
      : null,
    ...(withSeries ? { seriesBy: bucket, series } : {}),
  };
}
export type WeightTrendView = ReturnType<typeof presentWeightTrend>;

/* ---------- single readings ---------- */

export interface MeasurementEntry {
  metric: string;
  /** Local date the reading belongs to. */
  date: string;
  /** Exact instant; with the metric it names the reading for update_measurement and delete_measurement. */
  at: string;
  /** Wall-clock time where it was taken, HH:MM. */
  localTime: string;
  value: number;
  unit: string;
  note: string | null;
  source: string;
  /** True for readings entered through an assistant; device readings cannot be changed. */
  editable: boolean;
}

/** Single readings of the given metrics on local dates `from`..`to`, oldest first, at most `limit`. */
export async function listMeasurements(
  db: Db,
  userId: string,
  codes: readonly string[],
  from: string,
  to: string,
  options: { assistantOnly?: boolean; limit?: number } = {},
): Promise<{ entries: MeasurementEntry[]; truncated: boolean }> {
  const ids = codes.flatMap((code) => metricByCode(code)?.id ?? []);
  if (ids.length === 0) return { entries: [], truncated: false };
  const limit = options.limit ?? 500;
  // Offsets run from −12 h to +14 h, so a day either side of the local dates covers every reading that can fall on them.
  const rows = await db
    .select({ sample: samples, provider: dataSources.provider })
    .from(samples)
    .innerJoin(dataSources, eq(dataSources.id, samples.dataSourceId))
    .where(
      and(
        eq(samples.userId, userId),
        inArray(samples.metricId, ids),
        gte(samples.recordedAt, new Date(Date.parse(`${from}T00:00:00Z`) - DAY_MS)),
        lte(samples.recordedAt, new Date(Date.parse(`${to}T00:00:00Z`) + 2 * DAY_MS)),
        options.assistantOnly ? eq(dataSources.provider, "assistant") : undefined,
      ),
    )
    .orderBy(asc(samples.recordedAt), asc(samples.metricId));
  const entries: MeasurementEntry[] = [];
  let truncated = false;
  for (const { sample, provider } of rows) {
    const offset = sample.utcOffsetSeconds ?? 0;
    const date = localDateAtOffset(sample.recordedAt, offset);
    if (date < from || date > to) continue;
    if (entries.length === limit) {
      truncated = true;
      break;
    }
    const type = metricById(sample.metricId)!;
    entries.push({
      metric: type.code,
      date,
      at: sample.recordedAt.toISOString(),
      localTime: new Date(sample.recordedAt.getTime() + offset * 1000).toISOString().slice(11, 16),
      value: round(sample.value, 3),
      unit: type.unit,
      note: sample.note,
      source: provider,
      editable: provider === "assistant",
    });
  }
  return { entries, truncated };
}

/* ---------- tape measurements ---------- */

/** Each measured site with its latest and earliest value in the range (cm), for the dashboard. Sites never measured are absent. */
export async function getTapeMeasurements(db: Db, userId: string, from: string, to: string) {
  const days = await getDailyMetrics(db, userId, [...TAPE_SITES], from, to);
  return TAPE_SITES.flatMap((code) => {
    const values = days[code] ?? [];
    const latest = values.at(-1);
    if (!latest) return [];
    const earliest = values[0]!;
    return [
      {
        code,
        label: metricByCode(code)!.label,
        latest: { date: latest.date, cm: round(latest.value, 1) },
        // The first value in the range, when there is more than one day, so the page can show both without judging the difference.
        earliest: values.length > 1 ? { date: earliest.date, cm: round(earliest.value, 1) } : null,
        daysMeasured: values.length,
      },
    ];
  });
}

/* ---------- active energy and the activity credit ---------- */

export const DEFAULT_ACTIVITY_CREDIT_PERCENT = 100;

export interface ActivityCreditSetting {
  effectiveFrom: string;
  percent: number;
}

/** Every activity-credit setting, newest first. */
export async function getActivityCreditHistory(db: Db, userId: string): Promise<ActivityCreditSetting[]> {
  const rows = await db.select().from(activityCredit).where(eq(activityCredit.userId, userId)).orderBy(desc(activityCredit.effectiveFrom));
  return rows.map((row) => ({ effectiveFrom: row.effectiveFrom, percent: row.percent }));
}

/** The share in force on a local date: the newest setting on or before it, else 100 %. */
export const activityCreditOn = (history: readonly ActivityCreditSetting[], localDate: string): number =>
  history.find((setting) => setting.effectiveFrom <= localDate)?.percent ?? DEFAULT_ACTIVITY_CREDIT_PERCENT;

/** Kilocalories of active energy that count against intake at a share of 0–100 %, as a whole number. */
export const countedEnergy = (burnedKcal: number, creditPercent: number): number => Math.round((burnedKcal * creditPercent) / 100);

export interface ActiveEnergyDay {
  date: string;
  /** Active energy of the day in kcal, from one source only (see `source`). */
  burnedKcal: number;
  /** The part of burnedKcal that counts against calorie intake: burnedKcal × creditPercent / 100. */
  countedKcal: number;
  creditPercent: number;
  /** Where burnedKcal comes from: a provider (garmin, …), "assistant" (entries logged by hand) or "workouts" (the energy of that day's workouts). */
  source: string;
  /** Entries logged through an assistant that day, whether or not they are the day's figure. */
  entries: Array<{ at: string; localTime: string; kcal: number; note: string | null }>;
  /** Figures that exist for the day but were left out, because the source above already covers them. */
  notAdded?: { entriesKcal?: number; workoutsKcal?: number };
}

/**
 * Active energy per local day, with the part that counts against intake.
 *
 * Exactly one source is used per day, so nothing is counted twice:
 *  1. a day total of active energy reported by a source, the best-ranked one
 *     when there are several (source priority; a device outranks entries made
 *     through an assistant by default, and its total already contains the
 *     workouts someone might also log by hand);
 *  2. otherwise the sum of the energy of that day's workouts.
 * Days with neither are absent, never zero. The calorie target is not touched.
 */
export async function getActiveEnergy(db: Db, userId: string, from: string, to: string): Promise<ActiveEnergyDay[]> {
  const [daily, manual, workouts, credit] = await Promise.all([
    getDailyMetrics(db, userId, ["active_energy"], from, to),
    listMeasurements(db, userId, ["active_energy"], from, to, { assistantOnly: true, limit: 5000 }),
    db
      .select({ date: events.localDate, kcal: workoutDetails.energyKcal })
      .from(events)
      .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
      .where(and(eq(events.userId, userId), eq(events.category, "workout"), isNull(events.deletedAt), isNull(events.duplicateOf), isNotNull(workoutDetails.energyKcal), gte(events.localDate, from), lte(events.localDate, to))),
    getActivityCreditHistory(db, userId),
  ]);
  const totals = new Map((daily.active_energy ?? []).map((day) => [day.date, day]));
  const workoutKcal = new Map<string, number>();
  for (const workout of workouts) workoutKcal.set(workout.date, (workoutKcal.get(workout.date) ?? 0) + workout.kcal!);
  const entries = new Map<string, ActiveEnergyDay["entries"]>();
  for (const entry of manual.entries) {
    const list = entries.get(entry.date) ?? [];
    list.push({ at: entry.at, localTime: entry.localTime, kcal: Math.round(entry.value), note: entry.note });
    entries.set(entry.date, list);
  }

  const days: ActiveEnergyDay[] = [];
  for (const date of [...new Set([...totals.keys(), ...workoutKcal.keys()])].sort()) {
    const total = totals.get(date);
    const fromWorkouts = workoutKcal.get(date);
    const logged = entries.get(date) ?? [];
    const loggedKcal = logged.reduce((sum, entry) => sum + entry.kcal, 0);
    const burnedKcal = Math.round(total ? total.value : fromWorkouts!);
    const source = total ? total.source : "workouts";
    const creditPercent = activityCreditOn(credit, date);
    const notAdded = {
      ...(logged.length && source !== "assistant" ? { entriesKcal: loggedKcal } : {}),
      ...(fromWorkouts !== undefined && source !== "workouts" ? { workoutsKcal: Math.round(fromWorkouts) } : {}),
    };
    days.push({ date, burnedKcal, countedKcal: countedEnergy(burnedKcal, creditPercent), creditPercent, source, entries: logged, ...(Object.keys(notAdded).length ? { notAdded } : {}) });
  }
  return days;
}

/**
 * For the nutrition summary and goal progress: per local day, the active energy
 * burned and the part that counts against calorie intake. Days without activity
 * data are absent from the map (not zero). Net intake = intake − countedKcal;
 * the calorie target itself stays as it is.
 */
export async function countedActiveEnergy(db: Db, userId: string, from: string, to: string): Promise<Map<string, { burnedKcal: number; countedKcal: number; creditPercent: number }>> {
  const days = await getActiveEnergy(db, userId, from, to);
  return new Map(days.map((day) => [day.date, { burnedKcal: day.burnedKcal, countedKcal: day.countedKcal, creditPercent: day.creditPercent }]));
}
