import type { MetricCode } from "@dynadash/shared";
import type { CanonicalBatch, CanonicalDailyValue, CanonicalSample, CanonicalScore, CanonicalSleep, CanonicalWorkout, SleepStage } from "../../ingest/canonical.js";
import { num, positive } from "../types.js";
import { garminSport } from "./sports.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON; every field is checked before use */
type Json = Record<string, any>;

const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const instant = (metric: MetricCode, localDate: string, value: number | null): CanonicalDailyValue[] =>
  value === null ? [] : [{ metric, localDate, avg: value, min: value, max: value, last: value }];
const total = (metric: MetricCode, localDate: string, value: number | null): CanonicalDailyValue[] => (value === null ? [] : [{ metric, localDate, sum: value }]);

/** A timestamp that may be epoch milliseconds, epoch seconds or an ISO string (Garmin uses all three). */
function toDate(value: unknown): Date | null {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value > 1e11 ? value : value * 1000);
  if (typeof value === "string" && value !== "") {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return toDate(asNumber);
    // Garmin's "GMT" strings carry no zone marker.
    const parsed = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/** Garmin weights are grams in most APIs but the Personal API documents kilograms; anything over 1000 is taken as grams. */
const kilograms = (value: unknown): number | null => {
  const n = positive(value);
  return n === null ? null : n > 1000 ? n / 1000 : n;
};

// ---------- Personal API ----------

/** A workout from the activity list alone, for activities that have no file (manual entries). */
export function mapPersonalActivity(activity: Json): CanonicalWorkout | null {
  const start = toDate(activity.startTimeGMT) ?? toDate(activity.beginTimestamp);
  const elapsed = positive(activity.elapsedDuration) ?? positive(activity.duration);
  if (!start || elapsed === null) return null;
  const local = toDate(activity.startTimeLocal);
  const runCadence = positive(activity.averageRunningCadenceInStepsPerMinute);
  return {
    externalId: String(activity.activityId),
    startAt: start,
    endAt: new Date(start.getTime() + elapsed * 1000),
    utcOffsetSeconds: local ? Math.round((local.getTime() - start.getTime()) / 1000) : null,
    entryMethod: activity.manualActivity === true || activity.isManualActivity === true ? "manual" : "device",
    name: typeof activity.activityName === "string" ? activity.activityName : null,
    ...garminSport(activity.activityType?.typeKey),
    summary: {
      elapsedTimeS: elapsed,
      movingTimeS: positive(activity.movingDuration) ?? positive(activity.duration),
      distanceM: positive(activity.distance),
      elevationGainM: num(activity.elevationGain),
      elevationLossM: num(activity.elevationLoss),
      avgHrBpm: positive(activity.averageHR),
      maxHrBpm: positive(activity.maxHR),
      avgPowerW: positive(activity.avgPower),
      maxPowerW: positive(activity.maxPower),
      normalizedPowerW: positive(activity.normPower),
      avgSpeedMps: positive(activity.averageSpeed),
      maxSpeedMps: positive(activity.maxSpeed),
      // Running cadence is counted per foot strike; cycles per minute is half of it.
      avgCadenceRpm: runCadence !== null ? runCadence / 2 : positive(activity.averageBikingCadenceInRevPerMinute),
      energyKcal: positive(activity.calories),
      poolLengthM: positive(activity.poolLength),
      startLat: num(activity.startLatitude),
      startLng: num(activity.startLongitude),
      providerTrainingStress: positive(activity.trainingStressScore),
    },
  };
}

export function mapPersonalDailies(days: Json[]): CanonicalBatch {
  const dailyValues: CanonicalDailyValue[] = [];
  const scores: CanonicalScore[] = [];
  for (const day of days) {
    const date = day.calendarDate;
    if (!isDate(date)) continue;
    dailyValues.push(
      ...total("steps", date, num(day.movement?.steps?.value)),
      ...total("distance", date, num(day.movement?.steps?.distanceInMeters)),
      ...total("floors_climbed", date, num(day.movement?.floorsAscended?.value)),
      ...total("active_energy", date, num(day.calories?.burnedActive)),
      ...total("basal_energy", date, num(day.calories?.burnedResting)),
      ...total("total_energy", date, num(day.calories?.burnedTotal)),
      ...total("moderate_intensity_time", date, num(day.intensityMinutes?.moderate) === null ? null : day.intensityMinutes.moderate * 60),
      ...total("vigorous_intensity_time", date, num(day.intensityMinutes?.vigorous) === null ? null : day.intensityMinutes.vigorous * 60),
      ...instant("resting_heart_rate", date, positive(day.heartRate?.restingValue)),
      ...instant("respiratory_rate", date, positive(day.respiration?.avgValue)),
      ...instant("oxygen_saturation", date, positive(day.pulseOx?.avgValue)),
    );
    const stress = positive(day.stress?.avgLevel);
    if (stress !== null) dailyValues.push({ metric: "garmin_stress_level", localDate: date, avg: stress, max: positive(day.stress?.maxLevel) });
    const high = positive(day.bodyBattery?.maxValue);
    if (high !== null) {
      const components = Object.fromEntries(
        (["minValue", "chargedValue", "drainedValue"] as const).flatMap((key) => (num(day.bodyBattery[key]) === null ? [] : [[key.replace("Value", ""), day.bodyBattery[key] as number]])),
      );
      scores.push({ kind: "body_battery", localDate: date, value: high, scaleMax: 100, components });
    }
  }
  return { dailyValues, scores };
}

export function mapPersonalSleeps(nights: Json[]): CanonicalSleep[] {
  const sleeps: CanonicalSleep[] = [];
  for (const night of nights) {
    const start = toDate(night.sleepStartTimestampGMT);
    const end = toDate(night.sleepEndTimestampGMT);
    if (!start || !end || end <= start) continue;
    const localStart = toDate(night.sleepStartTimestampLocal);
    sleeps.push({
      externalId: night.id !== undefined && night.id !== null ? String(night.id) : isDate(night.calendarDate) ? night.calendarDate : null,
      startAt: start,
      endAt: end,
      utcOffsetSeconds: localStart ? Math.round((localStart.getTime() - start.getTime()) / 1000) : null,
      entryMethod: "device",
      inBedS: (end.getTime() - start.getTime()) / 1000,
      asleepS: positive(night.sleepTimeSeconds),
      deepS: num(night.deepSleepSeconds),
      lightS: num(night.lightSleepSeconds),
      remS: num(night.remSleepSeconds),
      awakeS: num(night.awakeSleepSeconds),
      score: positive(night.sleepScores?.overall?.value),
    });
  }
  return sleeps;
}

export function mapPersonalHrv(summaries: Json[]): CanonicalDailyValue[] {
  return summaries.flatMap((day) => (isDate(day.calendarDate) ? instant("hrv_rmssd", day.calendarDate, positive(day.lastNightAvg)) : []));
}

export function mapPersonalWeights(entries: Json[]): CanonicalSample[] {
  const samples: CanonicalSample[] = [];
  for (const entry of entries) {
    const at = toDate(entry.timestampGMT) ?? toDate(entry.date);
    if (!at) continue;
    const local = toDate(entry.date);
    const offset = entry.timestampGMT !== undefined && local ? Math.round((local.getTime() - at.getTime()) / 1000) : null;
    const push = (metric: MetricCode, value: number | null) => {
      // Offsets beyond a day mean the two timestamps were not a GMT/local pair after all.
      if (value !== null) samples.push({ metric, recordedAt: at, utcOffsetSeconds: offset !== null && Math.abs(offset) <= 14 * 3600 ? offset : null, value });
    };
    push("weight", kilograms(entry.weight));
    push("body_fat_percentage", positive(entry.bodyFat));
    push("body_water_percentage", positive(entry.bodyWater));
    push("bone_mass", kilograms(entry.boneMass));
    push("skeletal_muscle_mass", kilograms(entry.muscleMass));
    push("body_mass_index", positive(entry.bmi));
  }
  return samples;
}

export function mapPersonalVo2Max(entries: Json[]): CanonicalDailyValue[] {
  return entries.flatMap((entry) => {
    const best = entry.generic ?? entry.cycling ?? entry.rowing;
    return best && isDate(best.calendarDate) ? instant("vo2_max", best.calendarDate, positive(best.vo2MaxPreciseValue) ?? positive(best.vo2MaxValue)) : [];
  });
}

// ---------- Partner API (push payloads) ----------

const localDateOf = (item: Json, startKey = "startTimeInSeconds", offsetKey = "startTimeOffsetInSeconds"): string | null => {
  if (isDate(item.calendarDate)) return item.calendarDate;
  const start = num(item[startKey]);
  return start === null ? null : new Date((start + (num(item[offsetKey]) ?? 0)) * 1000).toISOString().slice(0, 10);
};

const average = (values: unknown): number | null => {
  const numbers = Object.values((values ?? {}) as Record<string, unknown>).map(num).filter((value): value is number => value !== null && value > 0);
  return numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : null;
};

export function mapPushActivity(item: Json): CanonicalWorkout | null {
  const summary: Json = item.summary ?? item;
  const start = positive(summary.startTimeInSeconds);
  const duration = positive(summary.durationInSeconds);
  const id = item.activityId ?? summary.activityId ?? item.summaryId;
  if (start === null || duration === null || id === undefined || id === null) return null;
  const runCadence = positive(summary.averageRunCadenceInStepsPerMinute);
  return {
    externalId: String(id),
    startAt: new Date(start * 1000),
    endAt: new Date((start + duration) * 1000),
    utcOffsetSeconds: num(summary.startTimeOffsetInSeconds),
    entryMethod: summary.manual === true ? "manual" : "device",
    name: typeof summary.activityName === "string" ? summary.activityName : null,
    ...garminSport(summary.activityType),
    device: typeof summary.deviceName === "string" && summary.deviceName && summary.deviceName !== "unknown" ? { manufacturer: "garmin", model: summary.deviceName } : undefined,
    summary: {
      elapsedTimeS: duration,
      movingTimeS: duration,
      distanceM: positive(summary.distanceInMeters),
      elevationGainM: num(summary.totalElevationGainInMeters),
      elevationLossM: num(summary.totalElevationLossInMeters),
      avgHrBpm: positive(summary.averageHeartRateInBeatsPerMinute),
      maxHrBpm: positive(summary.maxHeartRateInBeatsPerMinute),
      avgSpeedMps: positive(summary.averageSpeedInMetersPerSecond),
      maxSpeedMps: positive(summary.maxSpeedInMetersPerSecond),
      avgCadenceRpm: runCadence !== null ? runCadence / 2 : positive(summary.averageBikeCadenceInRoundsPerMinute),
      energyKcal: positive(summary.activeKilocalories),
      startLat: num(summary.startingLatitudeInDegree),
      startLng: num(summary.startingLongitudeInDegree),
    },
  } as CanonicalWorkout;
}

function mapPushDailies(items: Json[]): CanonicalBatch {
  const dailyValues: CanonicalDailyValue[] = [];
  const scores: CanonicalScore[] = [];
  for (const day of items) {
    const date = localDateOf(day);
    if (!date) continue;
    dailyValues.push(
      ...total("steps", date, num(day.steps)),
      ...total("distance", date, num(day.distanceInMeters)),
      ...total("floors_climbed", date, num(day.floorsClimbed)),
      ...total("active_energy", date, num(day.activeKilocalories)),
      ...total("basal_energy", date, num(day.bmrKilocalories)),
      ...total("active_time", date, num(day.activeTimeInSeconds)),
      ...total("moderate_intensity_time", date, num(day.moderateIntensityDurationInSeconds)),
      ...total("vigorous_intensity_time", date, num(day.vigorousIntensityDurationInSeconds)),
      ...instant("resting_heart_rate", date, positive(day.restingHeartRateInBeatsPerMinute)),
    );
    const stress = positive(day.averageStressLevel);
    if (stress !== null) dailyValues.push({ metric: "garmin_stress_level", localDate: date, avg: stress, max: positive(day.maxStressLevel) });
    const high = positive(day.bodyBatteryHighestValue);
    if (high !== null) {
      const parts = { min: num(day.bodyBatteryLowestValue), charged: num(day.bodyBatteryChargedValue), drained: num(day.bodyBatteryDrainedValue) };
      scores.push({ kind: "body_battery", localDate: date, value: high, scaleMax: 100, components: Object.fromEntries(Object.entries(parts).filter(([, value]) => value !== null)) as Record<string, number> });
    }
  }
  return { dailyValues, scores };
}

const STAGES: Record<string, SleepStage> = { deep: "deep", light: "light", rem: "rem", awake: "awake" };

function mapPushSleeps(items: Json[]): CanonicalSleep[] {
  const sleeps: CanonicalSleep[] = [];
  for (const night of items) {
    const start = positive(night.startTimeInSeconds);
    const duration = positive(night.durationInSeconds);
    if (start === null || duration === null) continue;
    const segments = Object.entries((night.sleepLevelsMap ?? {}) as Record<string, Json[]>)
      .flatMap(([level, ranges]) => (STAGES[level] && Array.isArray(ranges) ? ranges.map((range) => ({ stage: STAGES[level]!, from: num(range.startTimeInSeconds), to: num(range.endTimeInSeconds) })) : []))
      .filter((segment): segment is { stage: SleepStage; from: number; to: number } => segment.from !== null && segment.to !== null)
      .sort((a, b) => a.from - b.from);
    // The stage timeline can run past the reported duration; the night ends when the last stage does.
    const end = Math.max(start + duration, ...segments.map((segment) => segment.to));
    const asleep = [night.deepSleepDurationInSeconds, night.lightSleepDurationInSeconds, night.remSleepInSeconds].map(num);
    sleeps.push({
      externalId: night.summaryId ? String(night.summaryId) : null,
      startAt: new Date(start * 1000),
      endAt: new Date(end * 1000),
      utcOffsetSeconds: num(night.startTimeOffsetInSeconds),
      entryMethod: "device",
      inBedS: end - start,
      asleepS: asleep.some((value) => value !== null) ? asleep.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null,
      deepS: asleep[0]!,
      lightS: asleep[1]!,
      remS: asleep[2]!,
      awakeS: num(night.awakeDurationInSeconds),
      stages: segments.map((segment) => ({ at: new Date(segment.from * 1000), stage: segment.stage })),
      score: positive(night.overallSleepScore?.value),
    });
  }
  return sleeps;
}

function mapPushBodyComps(items: Json[]): CanonicalSample[] {
  const samples: CanonicalSample[] = [];
  for (const item of items) {
    const at = positive(item.measurementTimeInSeconds);
    if (at === null) continue;
    const base = { recordedAt: new Date(at * 1000), utcOffsetSeconds: num(item.measurementTimeOffsetInSeconds) };
    const push = (metric: MetricCode, value: number | null) => {
      if (value !== null) samples.push({ metric, ...base, value });
    };
    const grams = (value: unknown) => (positive(value) === null ? null : (value as number) / 1000);
    push("weight", grams(item.weightInGrams));
    push("body_fat_percentage", positive(item.bodyFatInPercent));
    push("body_mass_index", positive(item.bodyMassIndex));
    push("skeletal_muscle_mass", grams(item.muscleMassInGrams));
    push("bone_mass", grams(item.boneMassInGrams));
    push("body_water_percentage", positive(item.bodyWaterInPercent));
  }
  return samples;
}

/** Maps one push payload (everything except activity files, which need a download). Null means "nothing to store for this kind". */
export function mapPush(kind: string, items: Json[]): CanonicalBatch | null {
  switch (kind) {
    case "activities":
    case "manuallyUpdatedActivities":
      return { workouts: items.map(mapPushActivity).filter((workout): workout is CanonicalWorkout => workout !== null) };
    case "dailies":
      return mapPushDailies(items);
    case "sleeps":
      return { sleeps: mapPushSleeps(items) };
    case "hrv":
      return { dailyValues: items.flatMap((item) => { const date = localDateOf(item); return date ? instant("hrv_rmssd", date, positive(item.lastNightAvg)) : []; }) };
    case "bodyComps":
      return { samples: mapPushBodyComps(items) };
    case "userMetrics":
      return {
        dailyValues: items.flatMap((item) => (isDate(item.calendarDate) ? [...instant("vo2_max", item.calendarDate, positive(item.vo2Max)), ...instant("fitness_age", item.calendarDate, positive(item.fitnessAge))] : [])),
      };
    case "pulseox":
      return { dailyValues: items.flatMap((item) => { const date = localDateOf(item); return date ? instant("oxygen_saturation", date, average(item.timeOffsetSpo2Values)) : []; }) };
    case "allDayRespiration":
      return { dailyValues: items.flatMap((item) => { const date = localDateOf(item); return date ? instant("respiratory_rate", date, average(item.timeOffsetEpochToBreaths)) : []; }) };
    default:
      return null;
  }
}
