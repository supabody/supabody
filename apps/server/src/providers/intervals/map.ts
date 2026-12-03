import type { MetricCode, Sport, SubSport } from "@dynadash/shared";
import type { CanonicalDailyValue, CanonicalScore, CanonicalWorkout } from "../../ingest/canonical.js";
import { num, positive } from "../types.js";

/** Intervals.icu activity types (Strava's vocabulary) → sport and sub-sport. Used only when there is no original file. */
const TYPES: Record<string, [Sport, SubSport?]> = {
  Ride: ["cycling"], VirtualRide: ["cycling", "virtual_activity"], GravelRide: ["cycling", "gravel_cycling"], MountainBikeRide: ["cycling", "mountain"],
  EBikeRide: ["e_biking"], EMountainBikeRide: ["e_biking", "e_bike_mountain"], Handcycle: ["cycling", "hand_cycling"], TrackRide: ["cycling", "track_cycling"],
  Run: ["running"], VirtualRun: ["running", "virtual_activity"], TrailRun: ["running", "trail"],
  Swim: ["swimming", "lap_swimming"], OpenWaterSwim: ["swimming", "open_water"],
  Walk: ["walking"], Hike: ["hiking"], Snowshoe: ["snowshoeing"],
  NordicSki: ["cross_country_skiing"], RollerSki: ["cross_country_skiing"], AlpineSki: ["alpine_skiing"], BackcountrySki: ["alpine_skiing", "backcountry"], Snowboard: ["snowboarding"],
  Rowing: ["rowing"], VirtualRow: ["rowing", "indoor_rowing"], Canoeing: ["paddling"], Kayaking: ["kayaking"], StandUpPaddling: ["stand_up_paddleboarding"],
  Surfing: ["surfing"], Kitesurf: ["kitesurfing"], Windsurf: ["windsurfing"], Sail: ["sailing"],
  WeightTraining: ["training", "strength_training"], Workout: ["training", "cardio_training"], Crossfit: ["training", "cardio_training"], HighIntensityIntervalTraining: ["hiit"],
  Yoga: ["training", "yoga"], Pilates: ["training", "pilates"], Elliptical: ["fitness_equipment", "elliptical"], StairStepper: ["fitness_equipment", "stair_climbing"],
  RockClimbing: ["rock_climbing"], IceSkate: ["ice_skating"], InlineSkate: ["inline_skating"], Golf: ["golf"],
  Soccer: ["soccer"], Tennis: ["tennis"], Badminton: ["racket", "badminton"], Squash: ["racket", "squash"], Pickleball: ["racket", "pickleball"], TableTennis: ["racket", "table_tennis"],
};

/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON; every field is checked before use */
type Json = Record<string, any>;

/** True for placeholders Intervals.icu returns where it may not share the data (e.g. activities that came from Strava). */
export function isStub(activity: Json): boolean {
  return positive(activity.elapsed_time) === null && positive(activity.moving_time) === null;
}

/** Builds a workout from the summary alone, for activities without an original file (manual entries). */
export function mapActivitySummary(activity: Json): CanonicalWorkout | null {
  const start = new Date(String(activity.start_date ?? ""));
  const elapsed = positive(activity.elapsed_time) ?? positive(activity.moving_time);
  if (Number.isNaN(start.getTime()) || elapsed === null) return null;
  const local = Date.parse(`${String(activity.start_date_local ?? "").replace(/Z$/, "")}Z`);
  const [sport, subSport] = TYPES[String(activity.type)] ?? ["generic"];
  return {
    externalId: String(activity.id),
    startAt: start,
    endAt: new Date(start.getTime() + elapsed * 1000),
    utcOffsetSeconds: Number.isNaN(local) ? null : Math.round((local - start.getTime()) / 1000),
    timeZone: typeof activity.timezone === "string" ? activity.timezone : null,
    entryMethod: activity.source === "MANUAL" ? "manual" : "device",
    name: typeof activity.name === "string" ? activity.name : null,
    sport,
    subSport: activity.trainer === true && sport === "cycling" && !subSport ? "indoor_cycling" : (subSport ?? "generic"),
    device: typeof activity.device_name === "string" && activity.device_name ? { model: activity.device_name } : undefined,
    summary: {
      elapsedTimeS: elapsed,
      movingTimeS: positive(activity.moving_time),
      distanceM: positive(activity.distance),
      elevationGainM: num(activity.total_elevation_gain),
      elevationLossM: num(activity.total_elevation_loss),
      avgHrBpm: positive(activity.average_heartrate),
      maxHrBpm: positive(activity.max_heartrate),
      avgPowerW: positive(activity.icu_average_watts),
      normalizedPowerW: positive(activity.icu_weighted_avg_watts),
      avgSpeedMps: positive(activity.average_speed),
      maxSpeedMps: positive(activity.max_speed),
      avgCadenceRpm: positive(activity.average_cadence),
      energyKcal: positive(activity.calories),
      workKj: positive(activity.icu_joules) === null ? null : activity.icu_joules / 1000,
      avgTemperatureC: num(activity.average_temp),
      poolLengthM: positive(activity.pool_length),
      providerTrainingStress: num(activity.icu_training_load),
    },
  } as CanonicalWorkout;
}

const MMOL_TO_MGDL = 18.0156;

/** Wellness fields that are one reading for the day. */
const INSTANT: Array<[field: string, metric: MetricCode, convert?: (value: number) => number]> = [
  ["weight", "weight"],
  ["restingHR", "resting_heart_rate"],
  ["hrv", "hrv_rmssd"],
  ["hrvSDNN", "hrv_sdnn"],
  ["spO2", "oxygen_saturation"],
  ["respiration", "respiratory_rate"],
  ["bodyFat", "body_fat_percentage"],
  ["vo2max", "vo2_max"],
  ["systolic", "blood_pressure_systolic"],
  ["diastolic", "blood_pressure_diastolic"],
  ["bloodGlucose", "blood_glucose", (mmol) => mmol * MMOL_TO_MGDL],
];
/** Wellness fields that are a total for the day. */
const TOTALS: Array<[field: string, metric: MetricCode]> = [
  ["steps", "steps"],
  ["sleepSecs", "sleep_duration"],
  ["floorsClimbed", "floors_climbed"],
];

/** Maps wellness rows (one per local date). Zero in a field means "not entered" in Intervals.icu, so zeros are dropped. */
export function mapWellness(rows: Json[]): { dailyValues: CanonicalDailyValue[]; scores: CanonicalScore[] } {
  const dailyValues: CanonicalDailyValue[] = [];
  const scores: CanonicalScore[] = [];
  for (const row of rows) {
    const localDate = String(row.id ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) continue;
    for (const [field, metric, convert] of INSTANT) {
      const raw = positive(row[field]);
      if (raw === null) continue;
      const value = convert ? convert(raw) : raw;
      dailyValues.push({ metric, localDate, avg: value, min: value, max: value, last: value });
    }
    for (const [field, metric] of TOTALS) {
      const value = positive(row[field]);
      if (value !== null) dailyValues.push({ metric, localDate, sum: value });
    }
    const sleepScore = positive(row.sleepScore);
    if (sleepScore !== null) scores.push({ kind: "sleep", localDate, value: sleepScore, scaleMax: 100 });
    const readiness = positive(row.readiness);
    if (readiness !== null) scores.push({ kind: "readiness", localDate, value: readiness, scaleMax: 100 });
  }
  return { dailyValues, scores };
}
