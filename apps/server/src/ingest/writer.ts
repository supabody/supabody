import type { ConsentCategory, MetricType } from "@supabody/shared";
import { metricByCode } from "@supabody/shared";
import { and, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { readConsents } from "../api/consents.js";
import { readProfile } from "../api/profile.js";
import type { Db } from "../db/client.js";
import {
  athleteSettings, dailyAggregates, profiles, dailyLoad, dataSources, events, menstrualCycleDetails, samples, scores, sleepDetails, sourcePriorities,
  strengthExercises, workoutDetails, workoutLaps, workoutStreams,
} from "../db/schema/index.js";
import { workoutShape } from "../metrics/intervals.js";
import { type DayStress, computeLoadSeries } from "../metrics/load.js";
import {
  type Thresholds, channelStats, elevationChange, hrZoneBounds, normalizedPower, powerZoneBounds, recordedSeconds,
  effectiveThresholdHr, effortStress, loadShare, trainingStress, workKj, zoneSeconds,
} from "../metrics/workout.js";
import { storeWorkoutCurves } from "./curves.js";
import { replaceStrength } from "./strength.js";
import type {
  CanonicalBatch, CanonicalCycle, CanonicalDailyValue, CanonicalSample, CanonicalScore, CanonicalSleep, CanonicalWorkout, SourceDevice,
  WorkoutSummary,
} from "./canonical.js";
import { STREAM_CHANNELS, type StreamChannel, type Streams, decodeChannel, encodeChannel, tidyStreams } from "./streams.js";
import { addDays, localDateInZone, parseUserTime, resolveLocalDate, zoneOffsetSeconds, localDateAtOffset } from "./time.js";
import { rematchPlanned } from "../planning/match.js";

/** Which consent a stored record needs. Records without consent are not stored. */
const METRIC_CONSENT: Record<MetricType["category"], ConsentCategory> = {
  heart: "health_metrics",
  blood_respiratory: "health_metrics",
  fitness: "health_metrics",
  activity: "health_metrics",
  stress: "health_metrics",
  environment: "health_metrics",
  sleep: "sleep",
  body: "body",
  clinical: "clinical_readings",
  wellbeing: "health_metrics",
};

/** Default ranking when several providers report the same thing (lower wins). Users can override. */
export const DEFAULT_PROVIDER_RANK: Record<string, number> = {
  garmin: 10,
  apple_health: 30,
  file: 40,
  intervals_icu: 50,
  manual: 80,
  assistant: 90,
};

export interface IngestContext {
  db: Db;
  userId: string;
  /** garmin, intervals_icu, file, manual, assistant. */
  provider: string;
  connectionId: string | null;
  rawPayloadId: string | null;
  profileTimeZone: string;
  consents: ReadonlySet<ConsentCategory>;
  sourceIds: Map<string, string>;
}

export async function createIngestContext(
  db: Db,
  userId: string,
  origin: { provider: string; connectionId?: string | null; rawPayloadId?: string | null },
): Promise<IngestContext> {
  const [profile, consents] = await Promise.all([readProfile(db, userId), readConsents(db, userId)]);
  return {
    db,
    userId,
    provider: origin.provider,
    connectionId: origin.connectionId ?? null,
    rawPayloadId: origin.rawPayloadId ?? null,
    profileTimeZone: profile.timeZone,
    consents: new Set(consents.filter((consent) => consent.granted).map((consent) => consent.category)),
    sourceIds: new Map(),
  };
}

export interface IngestResult {
  workouts: { created: number; updated: number };
  sleeps: { created: number; updated: number };
  cycles: { created: number; updated: number };
  samples: number;
  dailyValues: number;
  scores: number;
  /** Records dropped because the user has not consented to that data category. */
  skippedForConsent: Partial<Record<ConsentCategory, number>>;
  workoutIds: string[];
}

function sourceKey(device: SourceDevice | undefined): string {
  if (device?.serial) return `device:${device.manufacturer ?? "unknown"}:${device.serial}`;
  if (device?.appId) return `app:${device.appId}:${device.model ?? ""}`;
  if (device?.model) return `model:${device.manufacturer ?? "unknown"}:${device.model}`;
  return "default";
}

async function resolveDataSource(ctx: IngestContext, device: SourceDevice | undefined): Promise<string> {
  const key = sourceKey(device);
  const cached = ctx.sourceIds.get(key);
  if (cached) return cached;
  const [row] = await ctx.db
    .insert(dataSources)
    .values({
      userId: ctx.userId,
      provider: ctx.provider,
      connectionId: ctx.connectionId,
      key,
      manufacturer: device?.manufacturer ?? null,
      deviceModel: device?.model ?? null,
      deviceType: device?.type ?? null,
    })
    .onConflictDoUpdate({
      target: [dataSources.userId, dataSources.provider, dataSources.key],
      set: { connectionId: ctx.connectionId },
    })
    .returning({ id: dataSources.id });
  ctx.sourceIds.set(key, row!.id);
  return row!.id;
}

/** Finds the stored event for an incoming one: by the provider's id first, by exact times otherwise. */
async function findExistingEvent(
  ctx: IngestContext,
  category: "workout" | "sleep",
  dataSourceId: string,
  record: { externalId: string | null; startAt: Date; endAt: Date },
) {
  if (record.externalId) {
    const [row] = await ctx.db
      .select({ id: events.id, editedFields: events.editedFields })
      .from(events)
      .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
      .where(
        and(
          eq(events.userId, ctx.userId),
          eq(events.category, category),
          eq(events.externalId, record.externalId),
          eq(dataSources.provider, ctx.provider),
        ),
      );
    return row;
  }
  const [row] = await ctx.db
    .select({ id: events.id, editedFields: events.editedFields })
    .from(events)
    .where(
      and(
        eq(events.dataSourceId, dataSourceId),
        eq(events.category, category),
        isNull(events.externalId),
        eq(events.startAt, record.startAt),
        eq(events.endAt, record.endAt),
      ),
    );
  return row;
}

/** Fills summary values the source left out with values computed from the streams. */
export function completeSummary(workout: Pick<CanonicalWorkout, "startAt" | "endAt" | "summary">, streams: Streams): WorkoutSummary {
  const s = { ...workout.summary };
  const elapsed = streams.elapsed_s;
  s.elapsedTimeS ??= (workout.endAt.getTime() - workout.startAt.getTime()) / 1000;
  if (!elapsed) return s;
  const fill = <K extends keyof WorkoutSummary>(key: K, value: number | null | undefined) => {
    if ((s[key] === null || s[key] === undefined) && value !== null && value !== undefined && !Number.isNaN(value)) s[key] = value;
  };
  fill("movingTimeS", recordedSeconds(elapsed));
  const lastValid = (values: Float64Array | undefined) => values?.findLast((value) => !Number.isNaN(value));
  const firstValid = (values: Float64Array | undefined) => values?.find((value) => !Number.isNaN(value));
  fill("distanceM", lastValid(streams.distance));
  const hr = channelStats(elapsed, streams.heart_rate);
  fill("avgHrBpm", hr.avg);
  fill("maxHrBpm", hr.max);
  const power = channelStats(elapsed, streams.power);
  fill("avgPowerW", power.avg);
  fill("maxPowerW", power.max);
  fill("normalizedPowerW", normalizedPower(elapsed, streams.power));
  fill("workKj", workKj(elapsed, streams.power));
  const speed = channelStats(elapsed, streams.speed);
  fill("maxSpeedMps", speed.max);
  fill("avgSpeedMps", s.distanceM && s.movingTimeS ? s.distanceM / s.movingTimeS : speed.avg);
  const cadence = channelStats(elapsed, streams.cadence, { skipZero: true });
  fill("avgCadenceRpm", cadence.avg);
  fill("maxCadenceRpm", cadence.max);
  fill("avgTemperatureC", channelStats(elapsed, streams.temperature).avg);
  const climb = elevationChange(streams.altitude);
  fill("elevationGainM", climb?.gainM);
  fill("elevationLossM", climb?.lossM);
  fill("startLat", firstValid(streams.lat));
  fill("startLng", firstValid(streams.lng));
  return s;
}

/** The athlete settings in force on a date: the latest entry on or before it, else the earliest one. */
export async function thresholdsOn(db: Db, userId: string, localDate: string): Promise<Thresholds> {
  const rows = await db.select().from(athleteSettings).where(eq(athleteSettings.userId, userId)).orderBy(athleteSettings.effectiveFrom);
  const row = rows.findLast((candidate) => candidate.effectiveFrom <= localDate) ?? rows[0];
  const [profile] = await db.select({ sex: profiles.sex }).from(profiles).where(eq(profiles.userId, userId));
  return {
    ftpW: row?.ftpW ?? null,
    thresholdHrBpm: row?.thresholdHrBpm ?? null,
    maxHrBpm: row?.maxHrBpm ?? null,
    restingHrBpm: row?.restingHrBpm ?? null,
    hrZoneBoundsBpm: row?.hrZoneBoundsBpm ?? null,
    powerZoneBoundsW: row?.powerZoneBoundsW ?? null,
    thresholdPaceMps: row?.thresholdPaceMps ?? null,
    sex: profile?.sex ?? null,
  };
}

/** The workout's shape from power, else speed for runs, else heart rate (see workoutShape). */
function describeShape(streams: Streams, thresholds: Thresholds, sport: string | null) {
  const elapsed = streams.elapsed_s;
  const has = (values: Float64Array | undefined) => values?.some((value) => value > 0) ?? false;
  // Power, then running speed, then heart rate; but a signal with a known threshold comes first. Without one, hard is judged
  // against the workout's own typical value, which misses a race or tempo run where most of the time is hard.
  const candidates = [
    { values: streams.power, signal: "power" as const, threshold: thresholds.ftpW },
    ...(sport === "running" ? [{ values: streams.speed, signal: "pace" as const, threshold: thresholds.thresholdPaceMps ?? null }] : []),
    { values: streams.heart_rate, signal: "heart_rate" as const, threshold: effectiveThresholdHr(thresholds) },
  ].filter((candidate) => has(candidate.values));
  const chosen = candidates.find((candidate) => candidate.threshold) ?? candidates[0];
  let shape: ReturnType<typeof workoutShape> = null;
  try {
    if (elapsed && chosen) shape = workoutShape({ elapsed, values: chosen.values!, signal: chosen.signal, threshold: chosen.threshold });
  } catch (error) {
    // A description is an extra: a recording it cannot be read from is still stored.
    console.error("[shape] workout shape could not be computed", error);
  }
  return { shape: shape?.summary ?? null, workIntervals: shape ? shape.intervals.map((interval) => ({ ...interval, signal: shape.signal })) : null };
}

/**
 * Raise when deriveWorkoutMetrics changes what it computes; stored workouts of an
 * older version are recomputed by backfillWorkoutMetrics. 1 = load from the
 * heart-rate stream, pace and effort, plus the workout's shape; 2 = the shape is
 * read from a signal whose threshold is known when there is one, with intensity
 * words on each signal's own scale.
 */
export const WORKOUT_METRICS_VERSION = 2;

/** Values Supabody derives from a workout's summary, streams and the thresholds of its day. */
export function deriveWorkoutMetrics(summary: WorkoutSummary, streams: Streams, thresholds: Thresholds, sport: string | null, perceivedEffort: number | null = null) {
  const elapsed = streams.elapsed_s;
  const stress = trainingStress({
    durationS: summary.movingTimeS ?? summary.elapsedTimeS ?? null,
    normalizedPowerW: summary.normalizedPowerW ?? null,
    avgHrBpm: summary.avgHrBpm ?? null,
    thresholds,
    sport,
    avgSpeedMps: summary.avgSpeedMps ?? null,
    ...(elapsed && streams.heart_rate ? { elapsed, heartRate: streams.heart_rate } : {}),
  });
  const provider = summary.providerTrainingStress;
  const hasProvider = provider !== null && provider !== undefined;
  // How hard it felt scores only what nothing else can: no thresholds, no provider figure.
  const felt = stress || hasProvider ? null : effortStress(summary.movingTimeS ?? summary.elapsedTimeS ?? null, perceivedEffort);
  return {
    intensityFactor: stress?.intensityFactor ?? felt?.intensityFactor ?? null,
    trainingStress: stress?.trainingStress ?? (hasProvider ? provider : null) ?? felt?.trainingStress ?? null,
    trainingStressMethod: stress ? stress.method : hasProvider ? ("provider" as const) : felt ? felt.method : null,
    ...describeShape(streams, thresholds, sport),
    hrZoneSeconds: elapsed ? zoneSeconds(elapsed, streams.heart_rate, hrZoneBounds(thresholds)) : null,
    powerZoneSeconds: elapsed ? zoneSeconds(elapsed, streams.power, powerZoneBounds(thresholds)) : null,
    metricsVersion: WORKOUT_METRICS_VERSION,
  };
}

/**
 * Recomputes the derived values of stored workouts computed by an older version
 * (or before versions existed), then each affected user's daily load, so fitness,
 * ramp and readiness rest on one model. Safe to run at any time and from several
 * processes at once. Returns the number of workouts recomputed.
 */
export async function backfillWorkoutMetrics(db: Db, options: { userId?: string; batchSize?: number } = {}): Promise<number> {
  const batchSize = options.batchSize ?? 100;
  let done = 0;
  for (;;) {
    const [next] = await db
      .select({ userId: events.userId })
      .from(events)
      .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
      .where(and(eq(events.category, "workout"), lt(workoutDetails.metricsVersion, WORKOUT_METRICS_VERSION), options.userId ? eq(events.userId, options.userId) : undefined))
      .limit(1);
    if (!next) return done;
    for (;;) {
      const batch = await db
        .select({ id: events.id })
        .from(events)
        .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
        .where(and(eq(events.userId, next.userId), eq(events.category, "workout"), lt(workoutDetails.metricsVersion, WORKOUT_METRICS_VERSION)))
        .limit(batchSize);
      if (batch.length === 0) break;
      for (const { id } of batch) {
        try {
          done += await recomputeWorkoutMetrics(db, next.userId, undefined, [id]);
        } catch (error) {
          // Keep the old values but mark the row, so one unreadable workout does not stop the backfill on every start.
          console.error(`[metrics] workout ${id} could not be recomputed`, error);
          await db.update(workoutDetails).set({ metricsVersion: WORKOUT_METRICS_VERSION }).where(eq(workoutDetails.eventId, id));
        }
      }
    }
    await recomputeDailyLoad(db, next.userId, (await readProfile(db, next.userId)).timeZone);
  }
}

export async function loadStreams(db: Db, eventId: string, channels?: readonly StreamChannel[]): Promise<Streams> {
  const rows = await db
    .select()
    .from(workoutStreams)
    .where(channels ? and(eq(workoutStreams.eventId, eventId), inArray(workoutStreams.channel, [...channels, "elapsed_s"])) : eq(workoutStreams.eventId, eventId));
  const streams: Streams = {};
  for (const row of rows) {
    if ((STREAM_CHANNELS as readonly string[]).includes(row.channel)) streams[row.channel as StreamChannel] = decodeChannel(row.data);
  }
  return streams;
}

async function upsertWorkout(ctx: IngestContext, workout: CanonicalWorkout): Promise<{ id: string; created: boolean }> {
  const { db } = ctx;
  const dataSourceId = await resolveDataSource(ctx, workout.device);
  const existing = await findExistingEvent(ctx, "workout", dataSourceId, workout);
  const localDate = resolveLocalDate(workout.startAt, workout, ctx.profileTimeZone);
  const edited = new Set(existing?.editedFields ?? []);

  return db.transaction(async (tx) => {
    let eventId: string;
    if (existing) {
      eventId = existing.id;
      await tx
        .update(events)
        .set({
          dataSourceId,
          // A later delivery without a name (e.g. the file after the summary) keeps the name already stored.
          ...(edited.has("name") || !workout.name ? {} : { name: workout.name }),
          startAt: workout.startAt,
          endAt: workout.endAt,
          utcOffsetSeconds: workout.utcOffsetSeconds ?? null,
          timeZone: workout.timeZone ?? null,
          localDate,
          providerState: workout.providerState ?? null,
          ...(ctx.rawPayloadId ? { rawPayloadId: ctx.rawPayloadId } : {}),
          revision: sql`${events.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(events.id, eventId));
    } else {
      const [row] = await tx
        .insert(events)
        .values({
          userId: ctx.userId,
          dataSourceId,
          externalId: workout.externalId,
          category: "workout",
          name: workout.name ?? null,
          startAt: workout.startAt,
          endAt: workout.endAt,
          utcOffsetSeconds: workout.utcOffsetSeconds ?? null,
          timeZone: workout.timeZone ?? null,
          localDate,
          entryMethod: workout.entryMethod,
          providerState: workout.providerState ?? null,
          rawPayloadId: ctx.rawPayloadId,
        })
        .returning({ id: events.id });
      eventId = row!.id;
    }

    // Streams absent from this delivery (e.g. a summary-only update) keep the stored ones.
    const streams = workout.streams ? tidyStreams(workout.streams) : await loadStreams(tx as unknown as Db, eventId);
    const summary = completeSummary(workout, streams);
    if (existing && (summary.providerTrainingStress === null || summary.providerTrainingStress === undefined)) {
      // A later delivery without the provider's figure (e.g. the file after the summary) keeps the one already stored.
      const [stored] = await tx.select({ value: workoutDetails.providerTrainingStress }).from(workoutDetails).where(eq(workoutDetails.eventId, eventId));
      summary.providerTrainingStress = stored?.value ?? null;
    }
    // The user's correction of the sport stands, and how hard it felt is theirs: the load model uses both.
    const [stored] = existing
      ? await tx.select({ sport: workoutDetails.sport, perceivedEffort: workoutDetails.perceivedEffort }).from(workoutDetails).where(eq(workoutDetails.eventId, eventId))
      : [];
    const sport = edited.has("sport") ? (stored?.sport ?? workout.sport) : workout.sport;
    const derived = deriveWorkoutMetrics(summary, streams, await thresholdsOn(tx as unknown as Db, ctx.userId, localDate), sport, stored?.perceivedEffort ?? null);
    const details = {
      ...(edited.has("sport") ? {} : { sport: workout.sport, subSport: workout.subSport }),
      elapsedTimeS: summary.elapsedTimeS ?? null,
      movingTimeS: summary.movingTimeS ?? null,
      distanceM: summary.distanceM ?? null,
      elevationGainM: summary.elevationGainM ?? null,
      elevationLossM: summary.elevationLossM ?? null,
      avgHrBpm: summary.avgHrBpm ?? null,
      maxHrBpm: summary.maxHrBpm ?? null,
      avgPowerW: summary.avgPowerW ?? null,
      maxPowerW: summary.maxPowerW ?? null,
      normalizedPowerW: summary.normalizedPowerW ?? null,
      avgSpeedMps: summary.avgSpeedMps ?? null,
      maxSpeedMps: summary.maxSpeedMps ?? null,
      avgCadenceRpm: summary.avgCadenceRpm ?? null,
      maxCadenceRpm: summary.maxCadenceRpm ?? null,
      energyKcal: summary.energyKcal ?? null,
      workKj: summary.workKj ?? null,
      avgTemperatureC: summary.avgTemperatureC ?? null,
      poolLengthM: summary.poolLengthM ?? null,
      startLat: summary.startLat ?? null,
      startLng: summary.startLng ?? null,
      providerTrainingStress: summary.providerTrainingStress ?? null,
      ...derived,
    };
    await tx
      .insert(workoutDetails)
      .values({ eventId, sport: workout.sport, subSport: workout.subSport, ...details })
      .onConflictDoUpdate({ target: workoutDetails.eventId, set: details });

    if (workout.laps) {
      await tx.delete(workoutLaps).where(eq(workoutLaps.eventId, eventId));
      if (workout.laps.length) {
        await tx.insert(workoutLaps).values(
          workout.laps.map((lap, index) => ({
            eventId,
            index,
            startAt: lap.startAt,
            elapsedTimeS: lap.elapsedTimeS ?? null,
            movingTimeS: lap.movingTimeS ?? null,
            distanceM: lap.distanceM ?? null,
            avgHrBpm: lap.avgHrBpm ?? null,
            maxHrBpm: lap.maxHrBpm ?? null,
            avgPowerW: lap.avgPowerW ?? null,
            avgSpeedMps: lap.avgSpeedMps ?? null,
            avgCadenceRpm: lap.avgCadenceRpm ?? null,
            elevationGainM: lap.elevationGainM ?? null,
            triggerMethod: lap.triggerMethod ?? null,
          })),
        );
      }
    }

    if (workout.streams) {
      await tx.delete(workoutStreams).where(eq(workoutStreams.eventId, eventId));
      const rows = STREAM_CHANNELS.flatMap((channel) => {
        const values = streams[channel];
        return values ? [{ eventId, channel, sampleCount: values.length, data: encodeChannel(channel, values) }] : [];
      });
      if (rows.length) await tx.insert(workoutStreams).values(rows);
      await storeWorkoutCurves(tx as unknown as Db, ctx.userId, eventId, workout.sport, streams);
    }
    if (workout.strength && !edited.has("strength")) await replaceStrength(tx as unknown as Db, ctx.userId, eventId, workout.strength);
    return { id: eventId, created: !existing };
  });
}

async function upsertSleep(ctx: IngestContext, sleep: CanonicalSleep): Promise<{ id: string; created: boolean }> {
  const dataSourceId = await resolveDataSource(ctx, sleep.device);
  const existing = await findExistingEvent(ctx, "sleep", dataSourceId, sleep);
  // A night belongs to the day the user woke up.
  const localDate = resolveLocalDate(sleep.endAt, sleep, ctx.profileTimeZone);
  return ctx.db.transaction(async (tx) => {
    let eventId: string;
    const common = {
      startAt: sleep.startAt,
      endAt: sleep.endAt,
      utcOffsetSeconds: sleep.utcOffsetSeconds ?? null,
      timeZone: sleep.timeZone ?? null,
      localDate,
      providerState: sleep.providerState ?? null,
    };
    if (existing) {
      eventId = existing.id;
      await tx.update(events).set({ ...common, dataSourceId, revision: sql`${events.revision} + 1`, updatedAt: new Date() }).where(eq(events.id, eventId));
    } else {
      const [row] = await tx
        .insert(events)
        .values({ ...common, userId: ctx.userId, dataSourceId, externalId: sleep.externalId, category: "sleep", entryMethod: sleep.entryMethod, rawPayloadId: ctx.rawPayloadId })
        .returning({ id: events.id });
      eventId = row!.id;
    }
    const details = {
      isNap: sleep.isNap ?? false,
      inBedS: sleep.inBedS ?? null,
      asleepS: sleep.asleepS ?? null,
      deepS: sleep.deepS ?? null,
      lightS: sleep.lightS ?? null,
      remS: sleep.remS ?? null,
      awakeS: sleep.awakeS ?? null,
      efficiencyPct: sleep.efficiencyPct ?? null,
      latencyS: sleep.latencyS ?? null,
      stages: sleep.stages?.map((entry) => ({ at: entry.at.toISOString(), stage: entry.stage })) ?? null,
    };
    await tx.insert(sleepDetails).values({ eventId, ...details }).onConflictDoUpdate({ target: sleepDetails.eventId, set: details });
    if (sleep.score !== null && sleep.score !== undefined && !(sleep.isNap ?? false)) {
      await tx
        .insert(scores)
        .values({ userId: ctx.userId, dataSourceId, kind: "sleep", localDate, value: sleep.score, scaleMax: 100, eventId })
        .onConflictDoUpdate({ target: [scores.dataSourceId, scores.kind, scores.localDate], set: { value: sleep.score, eventId } });
    }
    return { id: eventId, created: !existing };
  });
}

const DAY_MS = 86_400_000;

/**
 * Stores one menstrual cycle. The cycle's start date is its identity, so a later
 * delivery for the same cycle (now finished, or with a corrected period length) updates it.
 */
async function upsertCycle(ctx: IngestContext, cycle: CanonicalCycle): Promise<boolean | null> {
  // Day-valued: the event starts at the beginning of that calendar day where the user lives.
  const start = parseUserTime(`${cycle.startDate}T00:00`, ctx.profileTimeZone);
  if (!start) return null;
  const dataSourceId = await resolveDataSource(ctx, cycle.device);
  const days = cycle.cycleLengthDays ?? cycle.predictedCycleLengthDays ?? cycle.periodLengthDays ?? 1;
  const common = { startAt: start.instant, endAt: new Date(start.instant.getTime() + days * DAY_MS), utcOffsetSeconds: start.utcOffsetSeconds, localDate: cycle.startDate };
  const details = { periodLengthDays: cycle.periodLengthDays ?? null, cycleLengthDays: cycle.cycleLengthDays ?? null, predictedCycleLengthDays: cycle.predictedCycleLengthDays ?? null };
  return ctx.db.transaction(async (tx) => {
    const own = and(eq(events.dataSourceId, dataSourceId), eq(events.category, "menstrual_cycle"));
    // A corrected start date replaces the earlier record: one source never reports two cycles starting within ten days.
    await tx.delete(events).where(and(own, ne(events.externalId, cycle.startDate), sql`${events.localDate} between ${addDays(cycle.startDate, -10)}::date and ${addDays(cycle.startDate, 10)}::date`));
    const [existing] = await tx.select({ id: events.id }).from(events).where(and(own, eq(events.externalId, cycle.startDate)));
    let eventId = existing?.id;
    if (eventId) await tx.update(events).set({ ...common, revision: sql`${events.revision} + 1`, updatedAt: new Date() }).where(eq(events.id, eventId));
    else {
      const [row] = await tx
        .insert(events)
        .values({ ...common, userId: ctx.userId, dataSourceId, externalId: cycle.startDate, category: "menstrual_cycle", entryMethod: "device", rawPayloadId: ctx.rawPayloadId })
        .returning({ id: events.id });
      eventId = row!.id;
    }
    await tx.insert(menstrualCycleDetails).values({ eventId, ...details }).onConflictDoUpdate({ target: menstrualCycleDetails.eventId, set: details });
    return !existing;
  });
}

/** Rebuilds Supabody's own per-day aggregates of one source and metric from its samples in a time range. */
async function rollUpSamples(db: Db, userId: string, group: { dataSourceId: string; metricId: number; from: Date; to: Date }): Promise<void> {
  await db.execute(sql`
    insert into daily_aggregates (user_id, data_source_id, metric_id, local_date, computed_by, sum, avg, min, max, last, count, updated_at)
    select ${userId}::uuid, data_source_id, metric_id,
           ((recorded_at at time zone 'UTC') + make_interval(secs => utc_offset_seconds))::date as local_date,
           'supabody', sum(value), avg(value), min(value), max(value),
           (array_agg(value order by recorded_at desc))[1], count(*)::int, now()
    from samples
    where data_source_id = ${group.dataSourceId}::uuid and metric_id = ${group.metricId}
      and recorded_at >= ${new Date(group.from.getTime() - DAY_MS).toISOString()}::timestamptz
      and recorded_at <= ${new Date(group.to.getTime() + DAY_MS).toISOString()}::timestamptz
    group by data_source_id, metric_id, local_date
    on conflict (data_source_id, metric_id, local_date, computed_by) do update
      set sum = excluded.sum, avg = excluded.avg, min = excluded.min, max = excluded.max,
          last = excluded.last, count = excluded.count, updated_at = now()`);
}

/** Removes one sample and corrects the day's aggregate. Returns the removed value, or null when there was none. */
export async function deleteSample(db: Db, userId: string, key: { dataSourceId: string; metricId: number; recordedAt: Date }): Promise<number | null> {
  const [removed] = await db
    .delete(samples)
    .where(and(eq(samples.userId, userId), eq(samples.dataSourceId, key.dataSourceId), eq(samples.metricId, key.metricId), eq(samples.recordedAt, key.recordedAt)))
    .returning({ value: samples.value, utcOffsetSeconds: samples.utcOffsetSeconds });
  if (!removed) return null;
  const localDate = localDateAtOffset(key.recordedAt, removed.utcOffsetSeconds ?? 0);
  await db.execute(sql`
    delete from daily_aggregates
    where data_source_id = ${key.dataSourceId}::uuid and metric_id = ${key.metricId} and computed_by = 'supabody' and local_date = ${localDate}::date`);
  await rollUpSamples(db, userId, { ...key, from: key.recordedAt, to: key.recordedAt });
  return removed.value;
}

async function upsertSamples(ctx: IngestContext, incoming: CanonicalSample[]): Promise<number> {
  if (incoming.length === 0) return 0;
  const rows = [];
  for (const sample of incoming) {
    const type = metricByCode(sample.metric)!;
    rows.push({
      userId: ctx.userId,
      dataSourceId: await resolveDataSource(ctx, sample.device),
      metricId: type.id,
      recordedAt: sample.recordedAt,
      // Where the source gives no offset, the profile's zone at that instant is used and stored.
      utcOffsetSeconds: sample.utcOffsetSeconds ?? zoneOffsetSeconds(sample.recordedAt, ctx.profileTimeZone),
      windowSeconds: sample.windowSeconds ?? null,
      value: sample.value,
      note: sample.note ?? null,
    });
  }
  // Last one wins when a delivery repeats a key.
  const unique = [...new Map(rows.map((row) => [`${row.dataSourceId}|${row.metricId}|${row.recordedAt.getTime()}`, row])).values()];
  for (let i = 0; i < unique.length; i += 2000) {
    await ctx.db
      .insert(samples)
      .values(unique.slice(i, i + 2000))
      .onConflictDoUpdate({
        target: [samples.dataSourceId, samples.metricId, samples.recordedAt],
        set: { value: sql`excluded.value`, windowSeconds: sql`excluded.window_seconds`, utcOffsetSeconds: sql`excluded.utc_offset_seconds`, note: sql`excluded.note` },
      });
  }

  // Re-roll our own per-day aggregates for every source and metric touched, over the touched date range.
  const groups = new Map<string, { dataSourceId: string; metricId: number; from: Date; to: Date }>();
  for (const row of unique) {
    const key = `${row.dataSourceId}|${row.metricId}`;
    const group = groups.get(key);
    if (!group) groups.set(key, { dataSourceId: row.dataSourceId, metricId: row.metricId, from: row.recordedAt, to: row.recordedAt });
    else {
      if (row.recordedAt < group.from) group.from = row.recordedAt;
      if (row.recordedAt > group.to) group.to = row.recordedAt;
    }
  }
  for (const group of groups.values()) await rollUpSamples(ctx.db, ctx.userId, group);
  return unique.length;
}

async function upsertDailyValues(ctx: IngestContext, values: CanonicalDailyValue[]): Promise<number> {
  for (const value of values) {
    const stats = { sum: value.sum ?? null, avg: value.avg ?? null, min: value.min ?? null, max: value.max ?? null, last: value.last ?? null };
    await ctx.db
      .insert(dailyAggregates)
      .values({
        userId: ctx.userId,
        dataSourceId: await resolveDataSource(ctx, value.device),
        metricId: metricByCode(value.metric)!.id,
        localDate: value.localDate,
        computedBy: "provider",
        ...stats,
      })
      .onConflictDoUpdate({
        target: [dailyAggregates.dataSourceId, dailyAggregates.metricId, dailyAggregates.localDate, dailyAggregates.computedBy],
        set: { ...stats, updatedAt: new Date() },
      });
  }
  return values.length;
}

async function upsertScores(ctx: IngestContext, incoming: CanonicalScore[]): Promise<number> {
  for (const score of incoming) {
    const set = { value: score.value, scaleMax: score.scaleMax ?? null, qualifier: score.qualifier ?? null, components: score.components ?? null };
    await ctx.db
      .insert(scores)
      .values({ userId: ctx.userId, dataSourceId: await resolveDataSource(ctx, score.device), kind: score.kind, localDate: score.localDate, ...set })
      .onConflictDoUpdate({ target: [scores.dataSourceId, scores.kind, scores.localDate], set });
  }
  return incoming.length;
}

export async function providerRanks(db: Db, userId: string): Promise<(provider: string) => number> {
  const rows = await db.select().from(sourcePriorities).where(eq(sourcePriorities.userId, userId));
  const custom = new Map(rows.map((row) => [row.provider, row.rank]));
  return (provider) => custom.get(provider) ?? DEFAULT_PROVIDER_RANK[provider] ?? 70;
}

/**
 * Links copies of the same real-world workout that arrived from different sources
 * (e.g. Garmin and a FIT upload). Two workouts are the same when they overlap for
 * more than half of the shorter one. The best-ranked source's copy stays primary;
 * the others point at it through `duplicate_of`. Nothing is deleted.
 */
export async function linkDuplicateWorkouts(db: Db, userId: string, eventId: string): Promise<void> {
  const [self] = await db.select().from(events).where(eq(events.id, eventId));
  if (!self) return;
  const candidates = await db
    .select({ event: events, provider: dataSources.provider })
    .from(events)
    .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
    .where(
      and(
        eq(events.userId, userId),
        eq(events.category, "workout"),
        isNull(events.deletedAt),
        sql`${events.startAt} < ${self.endAt.toISOString()}::timestamptz`,
        sql`${events.endAt} > ${self.startAt.toISOString()}::timestamptz`,
      ),
    );
  const duration = (event: typeof self) => event.endAt.getTime() - event.startAt.getTime();
  const cluster = candidates.filter(({ event }) => {
    if (event.id === self.id) return true;
    if (event.dataSourceId === self.dataSourceId) return false;
    const overlap = Math.min(event.endAt.getTime(), self.endAt.getTime()) - Math.max(event.startAt.getTime(), self.startAt.getTime());
    return overlap > 0.5 * Math.min(duration(event), duration(self));
  });
  if (cluster.length < 2) {
    if (self.duplicateOf) await db.update(events).set({ duplicateOf: null }).where(eq(events.id, self.id));
    return;
  }
  const rank = await providerRanks(db, userId);
  cluster.sort((a, b) => rank(a.provider) - rank(b.provider) || a.event.createdAt.getTime() - b.event.createdAt.getTime());
  const primary = cluster[0]!.event.id;
  await db.update(events).set({ duplicateOf: null }).where(eq(events.id, primary));
  const hidden = cluster.slice(1).map(({ event }) => event.id);
  await db.update(events).set({ duplicateOf: primary }).where(inArray(events.id, hidden));
  await adoptStrength(db, cluster[0]!.event, hidden);
}

/**
 * Exercises and sets entered on a copy that is now hidden (typically logged through the
 * assistant, while the watch recorded the same session without sets) move to the copy
 * that is shown, when that one has none. They count as an edit there, so a later sync
 * of the shown copy does not replace them.
 */
async function adoptStrength(db: Db, primary: typeof events.$inferSelect, hiddenIds: string[]): Promise<void> {
  const rows = await db
    .select({ eventId: strengthExercises.eventId })
    .from(strengthExercises)
    .where(inArray(strengthExercises.eventId, [primary.id, ...hiddenIds]));
  if (rows.length === 0 || rows.some((row) => row.eventId === primary.id)) return;
  const donor = hiddenIds.find((id) => rows.some((row) => row.eventId === id))!;
  await db.transaction(async (tx) => {
    await tx.update(strengthExercises).set({ eventId: primary.id }).where(eq(strengthExercises.eventId, donor));
    await tx.update(events).set({ editedFields: [...new Set([...primary.editedFields, "strength"])], updatedAt: new Date() }).where(eq(events.id, primary.id));
  });
}

/** Rebuilds the user's whole training-load series from their primary, non-deleted workouts. */
export async function recomputeDailyLoad(db: Db, userId: string, profileTimeZone: string): Promise<void> {
  const rows = await db
    .select({
      localDate: events.localDate,
      sport: workoutDetails.sport,
      subSport: workoutDetails.subSport,
      stress: sql<number>`sum(coalesce(${workoutDetails.trainingStress}, 0))::float8`,
    })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "workout"), isNull(events.deletedAt), isNull(events.duplicateOf)))
    .groupBy(events.localDate, workoutDetails.sport, workoutDetails.subSport);
  const byDate = new Map<string, Exclude<DayStress, number>>();
  for (const row of rows) {
    const share = loadShare(row.sport, row.subSport);
    const day = byDate.get(row.localDate) ?? { total: 0, fitness: 0, fatigue: 0 };
    day.total += row.stress;
    day.fitness += row.stress * share.fitness;
    day.fatigue += row.stress * share.fatigue;
    byDate.set(row.localDate, day);
  }
  const series = computeLoadSeries(byDate, localDateInZone(new Date(), profileTimeZone));
  await db.transaction(async (tx) => {
    await tx.delete(dailyLoad).where(eq(dailyLoad.userId, userId));
    for (let i = 0; i < series.length; i += 2000) {
      await tx.insert(dailyLoad).values(series.slice(i, i + 2000).map((day) => ({ userId, ...day })));
    }
  });
}

/** Recomputes derived metrics of stored workouts, e.g. after the athlete's thresholds changed. */
export async function recomputeWorkoutMetrics(db: Db, userId: string, fromLocalDate?: string, eventIds?: string[]): Promise<number> {
  const rows = await db
    .select({ id: events.id, localDate: events.localDate, details: workoutDetails })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .where(
      and(
        eq(events.userId, userId),
        eq(events.category, "workout"),
        fromLocalDate ? sql`${events.localDate} >= ${fromLocalDate}` : undefined,
        eventIds ? inArray(events.id, eventIds) : undefined,
      ),
    );
  for (const row of rows) {
    const streams = await loadStreams(db, row.id, ["heart_rate", "power", "speed"]);
    // Rows stored before the provider's figure had its own column hold it only while it is the one in use.
    const provider = row.details.providerTrainingStress ?? (row.details.trainingStressMethod === "provider" ? row.details.trainingStress : null);
    const derived = deriveWorkoutMetrics({ ...row.details, providerTrainingStress: provider }, streams, await thresholdsOn(db, userId, row.localDate), row.details.sport, row.details.perceivedEffort);
    await db.update(workoutDetails).set({ ...derived, providerTrainingStress: provider }).where(eq(workoutDetails.eventId, row.id));
  }
  return rows.length;
}

/** Stores a batch of canonical records and refreshes everything derived from them. */
export async function writeBatch(ctx: IngestContext, batch: CanonicalBatch): Promise<IngestResult> {
  const result: IngestResult = {
    workouts: { created: 0, updated: 0 },
    sleeps: { created: 0, updated: 0 },
    cycles: { created: 0, updated: 0 },
    samples: 0,
    dailyValues: 0,
    scores: 0,
    skippedForConsent: {},
    workoutIds: [],
  };
  const allowed = <T>(items: T[] | undefined, category: (item: T) => ConsentCategory): T[] =>
    (items ?? []).filter((item) => {
      const needed = category(item);
      if (ctx.consents.has(needed)) return true;
      result.skippedForConsent[needed] = (result.skippedForConsent[needed] ?? 0) + 1;
      return false;
    });
  const metricConsent = (code: string) => METRIC_CONSENT[metricByCode(code)!.category];

  for (const workout of allowed(batch.workouts, () => "activity")) {
    const { id, created } = await upsertWorkout(ctx, workout);
    result.workouts[created ? "created" : "updated"]++;
    result.workoutIds.push(id);
  }
  for (const sleep of allowed(batch.sleeps, () => "sleep")) {
    const { created } = await upsertSleep(ctx, sleep);
    result.sleeps[created ? "created" : "updated"]++;
  }
  for (const cycle of allowed(batch.cycles, () => "reproductive_health")) {
    const created = await upsertCycle(ctx, cycle);
    if (created !== null) result.cycles[created ? "created" : "updated"]++;
  }
  result.samples = await upsertSamples(ctx, allowed(batch.samples, (sample) => metricConsent(sample.metric)));
  result.dailyValues = await upsertDailyValues(ctx, allowed(batch.dailyValues, (value) => metricConsent(value.metric)));
  result.scores = await upsertScores(ctx, allowed(batch.scores, (score) => (score.kind === "sleep" ? "sleep" : "health_metrics")));

  if (result.workoutIds.length) {
    for (const id of result.workoutIds) await linkDuplicateWorkouts(ctx.db, ctx.userId, id);
    await recomputeDailyLoad(ctx.db, ctx.userId, ctx.profileTimeZone);
    await rematchPlanned(ctx.db, ctx.userId, { eventIds: result.workoutIds });
  }
  return result;
}

