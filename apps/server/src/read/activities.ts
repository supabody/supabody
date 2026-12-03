import { and, desc, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { dataSources, events, workoutDetails, workoutLaps } from "../db/schema/index.js";
import { STREAM_CHANNELS, type StreamChannel, downsample } from "../ingest/streams.js";
import { readWorkoutCurves } from "../ingest/curves.js";
import { readStrength } from "../ingest/strength.js";
import { loadStreams } from "../ingest/writer.js";

export interface ActivityFilter {
  /** Local dates, inclusive (YYYY-MM-DD). */
  from?: string | undefined;
  to?: string | undefined;
  sport?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

const round = (value: number | null, digits = 0) => (value === null ? null : Number(value.toFixed(digits)));

function summarise(row: { event: typeof events.$inferSelect; details: typeof workoutDetails.$inferSelect; provider: string }) {
  const { event, details } = row;
  return {
    id: event.id,
    name: event.name,
    sport: details.sport,
    subSport: details.subSport,
    startAt: event.startAt.toISOString(),
    endAt: event.endAt.toISOString(),
    localDate: event.localDate,
    utcOffsetSeconds: event.utcOffsetSeconds,
    source: row.provider,
    entryMethod: event.entryMethod,
    elapsedTimeS: round(details.elapsedTimeS),
    movingTimeS: round(details.movingTimeS),
    distanceM: round(details.distanceM),
    elevationGainM: round(details.elevationGainM),
    avgHrBpm: round(details.avgHrBpm),
    maxHrBpm: round(details.maxHrBpm),
    avgPowerW: round(details.avgPowerW),
    normalizedPowerW: round(details.normalizedPowerW),
    avgSpeedMps: round(details.avgSpeedMps, 2),
    energyKcal: round(details.energyKcal),
    trainingStress: round(details.trainingStress, 1),
    trainingStressMethod: details.trainingStressMethod,
    intensityFactor: round(details.intensityFactor, 2),
    shape: details.shape,
    effort: details.perceivedEffort,
    feel: details.feel,
  };
}
export type ActivitySummary = ReturnType<typeof summarise>;

/** Workouts, newest first. Copies of the same workout from lower-ranked sources and deleted ones are left out. */
export async function listActivities(db: Db, userId: string, filter: ActivityFilter = {}): Promise<{ activities: ActivitySummary[]; total: number }> {
  const where = and(
    eq(events.userId, userId),
    eq(events.category, "workout"),
    isNull(events.deletedAt),
    isNull(events.duplicateOf),
    filter.from ? gte(events.localDate, filter.from) : undefined,
    filter.to ? lte(events.localDate, filter.to) : undefined,
    filter.sport ? eq(workoutDetails.sport, filter.sport) : undefined,
  );
  const base = () =>
    db.select({ event: events, details: workoutDetails, provider: dataSources.provider }).from(events)
      .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
      .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId));
  const rows = await base().where(where).orderBy(desc(events.startAt)).limit(Math.min(filter.limit ?? 50, 500)).offset(filter.offset ?? 0);
  const [count] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .where(where);
  return { activities: rows.map(summarise), total: count?.total ?? 0 };
}

/** One workout in full: every summary value, laps, zone times, and the other sources that reported it. */
export async function getActivity(db: Db, userId: string, id: string) {
  const [row] = await db
    .select({ event: events, details: workoutDetails, provider: dataSources.provider, device: dataSources.deviceModel })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
    .where(and(eq(events.id, id), eq(events.userId, userId), eq(events.category, "workout")));
  if (!row) return null;
  const laps = await db.select().from(workoutLaps).where(eq(workoutLaps.eventId, id)).orderBy(workoutLaps.index);
  const primaryId = row.event.duplicateOf ?? row.event.id;
  const copies = await db
    .select({ id: events.id, provider: dataSources.provider, duplicateOf: events.duplicateOf })
    .from(events)
    .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
    .where(and(eq(events.userId, userId), or(eq(events.id, primaryId), eq(events.duplicateOf, primaryId)), isNull(events.deletedAt)));
  const d = row.details;
  const streams = await loadStreams(db, id, []);
  return {
    ...summarise(row),
    device: row.device,
    deleted: row.event.deletedAt !== null,
    maxPowerW: round(d.maxPowerW),
    maxSpeedMps: round(d.maxSpeedMps, 2),
    avgCadenceRpm: round(d.avgCadenceRpm),
    maxCadenceRpm: round(d.maxCadenceRpm),
    elevationLossM: round(d.elevationLossM),
    workKj: round(d.workKj),
    avgTemperatureC: round(d.avgTemperatureC, 1),
    poolLengthM: d.poolLengthM,
    startLat: d.startLat,
    startLng: d.startLng,
    hrZoneSeconds: d.hrZoneSeconds,
    powerZoneSeconds: d.powerZoneSeconds,
    workIntervals: d.workIntervals,
    hasStreams: Boolean(streams.elapsed_s?.length),
    laps: laps.map((lap) => ({
      index: lap.index,
      startAt: lap.startAt.toISOString(),
      elapsedTimeS: round(lap.elapsedTimeS),
      movingTimeS: round(lap.movingTimeS),
      distanceM: round(lap.distanceM),
      avgHrBpm: round(lap.avgHrBpm),
      maxHrBpm: round(lap.maxHrBpm),
      avgPowerW: round(lap.avgPowerW),
      avgSpeedMps: round(lap.avgSpeedMps, 2),
      avgCadenceRpm: round(lap.avgCadenceRpm),
      elevationGainM: round(lap.elevationGainM),
      triggerMethod: lap.triggerMethod,
    })),
    /** Best average watts by duration (s) and best time (s) by distance (m) within this workout; null without streams. */
    bestEfforts: await readWorkoutCurves(db, id),
    /** Exercises and sets, for strength workouts; empty otherwise. */
    strength: await readStrength(db, id),
    alsoReportedBy: copies.filter((copy) => copy.id !== id).map((copy) => ({ id: copy.id, source: copy.provider, primary: copy.duplicateOf === null })),
  };
}
export type ActivityDetail = NonNullable<Awaited<ReturnType<typeof getActivity>>>;

/**
 * Streams of one workout, reduced to at most `maxPoints` samples. Values are
 * rounded for transport; a missing reading is null.
 */
export async function getActivityStreams(db: Db, userId: string, id: string, options: { channels?: StreamChannel[] | undefined; maxPoints?: number | undefined } = {}) {
  const [owned] = await db.select({ id: events.id }).from(events).where(and(eq(events.id, id), eq(events.userId, userId), eq(events.category, "workout")));
  if (!owned) return null;
  const full = await loadStreams(db, id, options.channels);
  const totalSamples = full.elapsed_s?.length ?? 0;
  const reduced = downsample(full, Math.max(10, Math.min(options.maxPoints ?? 500, 5000)));
  const digits: Partial<Record<StreamChannel, number>> = { lat: 6, lng: 6, speed: 2, altitude: 1, distance: 1, temperature: 1, elapsed_s: 0 };
  const channels: Partial<Record<StreamChannel, Array<number | null>>> = {};
  for (const channel of STREAM_CHANNELS) {
    const values = reduced[channel];
    if (!values) continue;
    const factor = 10 ** (digits[channel] ?? 0);
    channels[channel] = Array.from(values, (value) => (Number.isNaN(value) ? null : Math.round(value * factor) / factor));
  }
  return { totalSamples, samples: reduced.elapsed_s?.length ?? 0, channels };
}

export async function countBySport(db: Db, userId: string, from: string, to: string) {
  return db
    .select({
      sport: workoutDetails.sport,
      count: sql<number>`count(*)::int`,
      distanceM: sql<number>`coalesce(sum(${workoutDetails.distanceM}), 0)::float8`,
      movingTimeS: sql<number>`coalesce(sum(coalesce(${workoutDetails.movingTimeS}, ${workoutDetails.elapsedTimeS})), 0)::float8`,
      trainingStress: sql<number>`coalesce(sum(${workoutDetails.trainingStress}), 0)::float8`,
    })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "workout"), isNull(events.deletedAt), isNull(events.duplicateOf), gte(events.localDate, from), lte(events.localDate, to)))
    .groupBy(workoutDetails.sport);
}

