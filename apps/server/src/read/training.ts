import { WELLBEING_SCALES, metricByCode } from "@supabody/shared";
import { and, asc, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { dailyLoad, events, strengthExercises, strengthSets, workoutCurves, workoutDetails } from "../db/schema/index.js";
import { addDays } from "../ingest/time.js";
import { providerRanks, thresholdsOn } from "../ingest/writer.js";
import { PACE_DISTANCES_M, POWER_DURATIONS_S } from "../metrics/curves.js";
import { ONE_RM_FORMULA, type SetValues, summariseSets } from "../metrics/strength.js";
import { type Readiness, readinessOn } from "../metrics/readiness.js";
import { type RecentBests, type ThresholdSuggestion, suggestThresholds } from "../metrics/thresholds.js";
import { DEFAULT_TREND_OPTIONS, type TrendOptions, trendOn, trendSeries } from "../metrics/trends.js";
import { getDailyMetrics, getSleep } from "./health.js";

/** Workouts that count: the user's own, not deleted, and not a lower-ranked copy of another. */
export const countedWorkouts = (userId: string, from: string, to: string, sport?: string) =>
  and(
    eq(events.userId, userId),
    eq(events.category, "workout"),
    isNull(events.deletedAt),
    isNull(events.duplicateOf),
    gte(events.localDate, from),
    lte(events.localDate, to),
    sport ? eq(workoutDetails.sport, sport) : undefined,
  );

export interface BestEffort {
  activityId: string;
  date: string;
}
export interface SportBestEfforts {
  sport: string;
  /** Workouts with recorded streams in the range. */
  activities: number;
  /** Best average power per duration, shortest first. */
  power: Array<BestEffort & { durationS: number; watts: number }>;
  /** Best time per distance, shortest first. */
  pace: Array<BestEffort & { distanceM: number; timeS: number; speedMps: number }>;
}

/**
 * The best power and pace curves over a date range, per sport, with the workout
 * each best came from. Sports without any best effort are left out.
 */
export async function getBestEfforts(db: Db, userId: string, filter: { from: string; to: string; sport?: string | undefined }): Promise<SportBestEfforts[]> {
  const rows = await db
    .select({ id: events.id, date: events.localDate, sport: workoutDetails.sport, powerW: workoutCurves.powerW, paceS: workoutCurves.paceS })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .innerJoin(workoutCurves, eq(workoutCurves.eventId, events.id))
    .where(countedWorkouts(userId, filter.from, filter.to, filter.sport))
    .orderBy(asc(events.startAt));
  const bySport = new Map<string, { activities: number; power: Map<number, BestEffort & { watts: number }>; pace: Map<number, BestEffort & { timeS: number }> }>();
  for (const row of rows) {
    let sport = bySport.get(row.sport);
    if (!sport) bySport.set(row.sport, (sport = { activities: 0, power: new Map(), pace: new Map() }));
    sport.activities++;
    for (const [key, watts] of Object.entries(row.powerW)) {
      const current = sport.power.get(Number(key));
      if (!current || watts > current.watts) sport.power.set(Number(key), { watts, activityId: row.id, date: row.date });
    }
    for (const [key, timeS] of Object.entries(row.paceS)) {
      const current = sport.pace.get(Number(key));
      if (!current || timeS < current.timeS) sport.pace.set(Number(key), { timeS, activityId: row.id, date: row.date });
    }
  }
  return [...bySport.entries()]
    .map(([sport, best]) => ({
      sport,
      activities: best.activities,
      power: POWER_DURATIONS_S.flatMap((durationS) => {
        const effort = best.power.get(durationS);
        return effort ? [{ durationS, watts: Math.round(effort.watts), activityId: effort.activityId, date: effort.date }] : [];
      }),
      pace: PACE_DISTANCES_M.flatMap((distanceM) => {
        const effort = best.pace.get(distanceM);
        return effort ? [{ distanceM, timeS: effort.timeS, speedMps: Number((distanceM / effort.timeS).toFixed(3)), activityId: effort.activityId, date: effort.date }] : [];
      }),
    }))
    .filter((sport) => sport.power.length > 0 || sport.pace.length > 0)
    .sort((a, b) => b.activities - a.activities);
}

export type ZoneBucket = "week" | "month";

/** First day of the week (Monday) or month a local date falls in. */
export function bucketStart(localDate: string, bucket: ZoneBucket): string {
  if (bucket === "month") return `${localDate.slice(0, 7)}-01`;
  const weekday = new Date(`${localDate}T00:00:00Z`).getUTCDay();
  return addDays(localDate, -((weekday + 6) % 7));
}

function nextBucket(start: string, bucket: ZoneBucket): string {
  if (bucket === "week") return addDays(start, 7);
  const [year, month] = start.split("-").map(Number) as [number, number];
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
}

const addZones = (total: number[] | null, zones: number[] | null): number[] | null => {
  if (!zones) return total;
  const sum = total ? [...total] : [];
  zones.forEach((seconds, index) => (sum[index] = (sum[index] ?? 0) + seconds));
  return sum;
};

export interface ZonePeriod {
  /** First day of the week (a Monday) or of the month. */
  start: string;
  /** Workouts in the period, with or without zone data. */
  activities: number;
  /** Seconds per heart-rate zone, lowest first; null when no workout in the period has heart-rate zones. */
  hrZoneSeconds: number[] | null;
  powerZoneSeconds: number[] | null;
}

/**
 * Time in heart-rate and power zones summed per week or month, from the zone
 * seconds stored with each workout. Every period in the range is returned;
 * one without zone data has nulls, not zeros.
 */
export async function getZoneDistribution(db: Db, userId: string, filter: { from: string; to: string; sport?: string | undefined; bucket: ZoneBucket }): Promise<ZonePeriod[]> {
  const rows = await db
    .select({ date: events.localDate, hr: workoutDetails.hrZoneSeconds, power: workoutDetails.powerZoneSeconds })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .where(countedWorkouts(userId, filter.from, filter.to, filter.sport));
  const periods = new Map<string, ZonePeriod>();
  for (let start = bucketStart(filter.from, filter.bucket); start <= filter.to; start = nextBucket(start, filter.bucket)) {
    periods.set(start, { start, activities: 0, hrZoneSeconds: null, powerZoneSeconds: null });
  }
  for (const row of rows) {
    const period = periods.get(bucketStart(row.date, filter.bucket))!;
    period.activities++;
    period.hrZoneSeconds = addZones(period.hrZoneSeconds, row.hr);
    period.powerZoneSeconds = addZones(period.powerZoneSeconds, row.power);
  }
  return [...periods.values()];
}

const round2 = (value: number | null) => (value === null ? null : Number(value.toFixed(2)));

/**
 * Per-day values of one metric, the best-ranked source per day (the same rule
 * as getDailyMetrics). Sleep duration also counts nights recorded as sleep
 * sessions, since most devices report sleep that way and not as a daily value.
 */
async function dailyValues(db: Db, userId: string, codes: string[], from: string, to: string): Promise<Record<string, Map<string, number>>> {
  const daily = await getDailyMetrics(db, userId, codes, from, to);
  const result: Record<string, Map<string, number>> = Object.fromEntries(codes.map((code) => [code, new Map((daily[code] ?? []).map((value) => [value.date, value.value]))]));
  if (codes.includes("sleep_duration")) {
    const rank = await providerRanks(db, userId);
    const fromDaily = new Map((daily.sleep_duration ?? []).map((value) => [value.date, value.source]));
    const nights = new Map<string, number>();
    for (const night of await getSleep(db, userId, from, to)) {
      if (night.isNap || night.asleepS === null) continue;
      const dailySource = fromDaily.get(night.date);
      if (dailySource !== undefined && rank(dailySource) < rank(night.source)) continue;
      // Sleep split in two sessions on one date counts once, by its longest part.
      nights.set(night.date, Math.max(nights.get(night.date) ?? 0, night.asleepS));
    }
    for (const [date, seconds] of nights) result.sleep_duration!.set(date, seconds);
  }
  return result;
}

export interface MetricTrend {
  unit: string;
  latest: { date: string; value: number } | null;
  recentAvg: number | null;
  recentDaysWithData: number;
  baselineAvg: number | null;
  baselineDaysWithData: number;
  usualLow: number | null;
  usualHigh: number | null;
  delta: number | null;
  deltaPct: number | null;
  status: "within_usual_range" | "above_usual_range" | "below_usual_range" | "not_enough_data";
  /** One row per day, only when a series was asked for. */
  series?: Array<{ date: string; value: number | null; recentAvg: number | null; usualLow: number | null; usualHigh: number | null }>;
}

/**
 * How each metric's recent days compare with the user's own baseline, as of
 * `to`. Computed on every read: it is a few hundred numbers per metric, and a
 * stored copy would have to be rebuilt whenever a late reading arrives, a
 * reading is corrected or the source ranking changes.
 */
export async function getMetricTrends(
  db: Db,
  userId: string,
  codes: string[],
  query: { to: string; baselineDays?: number | undefined; seriesFrom?: string | undefined },
): Promise<Record<string, MetricTrend>> {
  const options: TrendOptions = { ...DEFAULT_TREND_OPTIONS, baselineDays: query.baselineDays ?? DEFAULT_TREND_OPTIONS.baselineDays };
  const known = codes.filter((code) => metricByCode(code));
  const lookback = options.recentDays + options.baselineDays;
  const from = addDays(query.seriesFrom ?? query.to, -lookback);
  const values = await dailyValues(db, userId, known, from, query.to);
  const result: Record<string, MetricTrend> = {};
  for (const code of known) {
    const days = values[code]!;
    const trend = trendOn(days, query.to, options);
    const latestDate = [...days.keys()].filter((date) => date <= query.to).sort().at(-1);
    result[code] = {
      unit: metricByCode(code)!.unit,
      latest: latestDate ? { date: latestDate, value: days.get(latestDate)! } : null,
      recentAvg: round2(trend.recentAvg),
      recentDaysWithData: trend.recentCount,
      baselineAvg: round2(trend.baselineAvg),
      baselineDaysWithData: trend.baselineCount,
      usualLow: round2(trend.usualLow),
      usualHigh: round2(trend.usualHigh),
      delta: round2(trend.delta),
      deltaPct: trend.deltaPct === null ? null : Number(trend.deltaPct.toFixed(1)),
      status: trend.status,
      ...(query.seriesFrom
        ? { series: trendSeries(days, query.seriesFrom, query.to, options).map((day) => ({ date: day.date, value: day.value, recentAvg: round2(day.recentAvg), usualLow: round2(day.usualLow), usualHigh: round2(day.usualHigh) })) }
        : {}),
    };
  }
  return result;
}

const SUGGESTION_WINDOW_DAYS = 90;

/** Threshold suggestions from the best efforts of the last 90 days (see suggestThresholds). */
export async function getThresholdSuggestions(db: Db, userId: string, today: string): Promise<ThresholdSuggestion[]> {
  const rows = await db
    .select({ id: events.id, date: events.localDate, sport: workoutDetails.sport, powerW: workoutCurves.powerW, paceS: workoutCurves.paceS, hrBpm: workoutCurves.hrBpm })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .innerJoin(workoutCurves, eq(workoutCurves.eventId, events.id))
    .where(countedWorkouts(userId, addDays(today, -(SUGGESTION_WINDOW_DAYS - 1)), today));
  const bests: RecentBests = {};
  const keep = (key: keyof RecentBests, value: number | undefined, row: { id: string; date: string }, lowerIsBetter = false) => {
    if (value === undefined) return;
    const current = bests[key];
    if (!current || (lowerIsBetter ? value < current.value : value > current.value)) bests[key] = { value, activityId: row.id, date: row.date };
  };
  for (const row of rows) {
    keep("hr60s", row.hrBpm["60"], row);
    keep("hr20m", row.hrBpm["1200"], row);
    if (row.sport === "cycling") keep("power20m", row.powerW["1200"], row);
    if (row.sport === "running") {
      keep("run5kS", row.paceS["5000"], row, true);
      keep("run10kS", row.paceS["10000"], row, true);
    }
  }
  const settings = await thresholdsOn(db, userId, today);
  return suggestThresholds(
    { ftpW: settings.ftpW, thresholdHrBpm: settings.thresholdHrBpm, maxHrBpm: settings.maxHrBpm, thresholdPaceMps: settings.thresholdPaceMps ?? null },
    bests,
  );
}

/** Daily readiness for each day from `from` to `to` (see readinessOn). Computed on read, like the trends it builds on. */
export async function getReadiness(db: Db, userId: string, from: string, to: string): Promise<Readiness[]> {
  const lookback = addDays(from, -31);
  const feelingCodes = Object.keys(WELLBEING_SCALES);
  const [values, load, feelings, felt] = await Promise.all([
    dailyValues(db, userId, ["hrv_rmssd", "resting_heart_rate", "sleep_duration"], lookback, to),
    db
      .select({ localDate: dailyLoad.localDate, tsb: dailyLoad.tsb })
      .from(dailyLoad)
      .where(and(eq(dailyLoad.userId, userId), gte(dailyLoad.localDate, addDays(from, -1)), lte(dailyLoad.localDate, to))),
    dailyValues(db, userId, feelingCodes, addDays(from, -1), to),
    db
      .select({ localDate: events.localDate, feel: sql<number>`min(${workoutDetails.feel})::int` })
      .from(events)
      .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
      .where(and(countedWorkouts(userId, addDays(from, -1), to), sql`${workoutDetails.feel} is not null`))
      .groupBy(events.localDate),
  ]);
  const inputs = {
    hrv: values.hrv_rmssd!,
    restingHr: values.resting_heart_rate!,
    sleep: values.sleep_duration!,
    form: new Map(load.map((row) => [row.localDate, row.tsb])),
    feelings,
    workoutFeel: new Map(felt.map((row) => [row.localDate, row.feel])),
  };
  const days: Readiness[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) days.push(readinessOn(inputs, date));
  return days;
}

/** Exercises the user has logged, most recently done first, to find the name or id to ask progress for. */
export async function listStrengthExercises(db: Db, userId: string, from: string, to: string) {
  const rows = await db
    .select({
      name: sql<string>`(array_agg(${strengthExercises.name} order by ${events.startAt} desc))[1]`,
      canonicalExerciseId: strengthExercises.canonicalExerciseId,
      sessions: sql<number>`count(distinct ${events.id})::int`,
      lastDate: sql<string>`max(${events.localDate})::text`,
    })
    .from(strengthExercises)
    .innerJoin(events, eq(events.id, strengthExercises.eventId))
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .where(countedWorkouts(userId, from, to))
    .groupBy(sql`coalesce(${strengthExercises.canonicalExerciseId}, lower(${strengthExercises.name}))`, strengthExercises.canonicalExerciseId)
    .orderBy(sql`max(${events.localDate}) desc`, sql`lower(min(${strengthExercises.name}))`);
  return rows;
}

/**
 * One exercise over time: per workout the best set, the estimated one-repetition
 * maximum and the volume. `exercise` matches the canonical id exactly or the
 * name without regard to case.
 */
export async function getStrengthProgress(db: Db, userId: string, query: { exercise: string; from: string; to: string }) {
  const wanted = query.exercise.trim();
  const rows = await db
    .select({ eventId: events.id, date: events.localDate, exerciseId: strengthExercises.id, name: strengthExercises.name, canonicalExerciseId: strengthExercises.canonicalExerciseId, set: strengthSets })
    .from(strengthExercises)
    .innerJoin(events, eq(events.id, strengthExercises.eventId))
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .leftJoin(strengthSets, eq(strengthSets.exerciseId, strengthExercises.id))
    .where(and(countedWorkouts(userId, query.from, query.to), or(eq(strengthExercises.canonicalExerciseId, wanted), sql`lower(${strengthExercises.name}) = lower(${wanted})`)))
    .orderBy(asc(events.startAt), asc(strengthExercises.index), asc(strengthSets.index));
  // The same exercise may appear twice in one workout; its sets are taken together.
  const sessions = new Map<string, { date: string; sets: SetValues[] }>();
  for (const row of rows) {
    let session = sessions.get(row.eventId);
    if (!session) sessions.set(row.eventId, (session = { date: row.date, sets: [] }));
    if (row.set) session.sets.push(row.set);
  }
  const summaries = [...sessions.entries()].map(([activityId, session]) => ({ activityId, date: session.date, ...summariseSets(session.sets) }));
  const withEstimate = summaries.filter((session) => session.estimatedOneRepMaxKg !== null);
  const best = withEstimate.reduce<(typeof summaries)[number] | null>((top, session) => (!top || session.estimatedOneRepMaxKg! > top.estimatedOneRepMaxKg! ? session : top), null);
  const last = rows.at(-1);
  return {
    exercise: last ? { name: last.name, canonicalExerciseId: last.canonicalExerciseId } : null,
    oneRepMaxFormula: ONE_RM_FORMULA,
    bestEstimatedOneRepMax: best ? { kg: best.estimatedOneRepMaxKg!, date: best.date, activityId: best.activityId, set: best.bestSet } : null,
    sessions: summaries,
  };
}
