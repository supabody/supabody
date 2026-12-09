import type { MetricCode, Sport, SubSport } from "@supabody/shared";
import type { Streams } from "./streams.js";

/**
 * Provider-independent records. Every adapter and file parser maps into these;
 * src/ingest/writer.ts is the only code that writes them to the database.
 * `null`/absent means the source did not report the value. Zero means zero.
 */
export interface SourceDevice {
  serial?: string | null;
  appId?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  type?: "watch" | "bike_computer" | "ring" | "band" | "scale" | "phone" | "app" | "other" | null;
}

export interface WorkoutSummary {
  elapsedTimeS?: number | null;
  movingTimeS?: number | null;
  distanceM?: number | null;
  elevationGainM?: number | null;
  elevationLossM?: number | null;
  avgHrBpm?: number | null;
  maxHrBpm?: number | null;
  avgPowerW?: number | null;
  maxPowerW?: number | null;
  normalizedPowerW?: number | null;
  avgSpeedMps?: number | null;
  maxSpeedMps?: number | null;
  avgCadenceRpm?: number | null;
  maxCadenceRpm?: number | null;
  energyKcal?: number | null;
  workKj?: number | null;
  avgTemperatureC?: number | null;
  poolLengthM?: number | null;
  startLat?: number | null;
  startLng?: number | null;
  /** Training stress as computed by the provider; used only when Supabody cannot compute its own. */
  providerTrainingStress?: number | null;
}

export interface CanonicalLap {
  startAt: Date;
  elapsedTimeS?: number | null;
  movingTimeS?: number | null;
  distanceM?: number | null;
  avgHrBpm?: number | null;
  maxHrBpm?: number | null;
  avgPowerW?: number | null;
  avgSpeedMps?: number | null;
  avgCadenceRpm?: number | null;
  elevationGainM?: number | null;
  triggerMethod?: string | null;
}

interface CanonicalEventBase {
  /** The source's stable id for the record, if it has one. */
  externalId: string | null;
  startAt: Date;
  endAt: Date;
  utcOffsetSeconds?: number | null;
  timeZone?: string | null;
  entryMethod: "device" | "file" | "manual" | "assistant";
  providerState?: string | null;
  device?: SourceDevice;
}

export interface CanonicalWorkout extends CanonicalEventBase {
  name?: string | null;
  sport: Sport;
  subSport: SubSport;
  summary: WorkoutSummary;
  laps?: CanonicalLap[];
  /** Absent = the source has no streams for this workout (existing streams are kept). */
  streams?: Streams;
  /** Absent = the source has no exercise detail for this workout (stored exercises are kept). */
  strength?: CanonicalStrengthExercise[];
}

export interface CanonicalStrengthSet {
  setType?: "warm_up" | "normal" | "drop" | "failure";
  /** What weightKg means; see LOAD_TYPES in src/metrics/strength.ts. Default: external. */
  loadType?: "external" | "bodyweight" | "weighted_bodyweight" | "assisted";
  reps?: number | null;
  weightKg?: number | null;
  /** Repetitions in reserve. */
  rir?: number | null;
  /** Rate of perceived exertion, 1–10. */
  rpe?: number | null;
  /** For timed sets. */
  durationS?: number | null;
  /** For distance sets (a sled push, a carry). */
  distanceM?: number | null;
}

/** One exercise of a strength workout with its sets, in the order performed. */
export interface CanonicalStrengthExercise {
  name: string;
  canonicalExerciseId?: string | null;
  /** Exercises sharing a value were done as a superset. */
  supersetGroup?: string | null;
  notes?: string | null;
  sets: CanonicalStrengthSet[];
}

export type SleepStage = "awake" | "light" | "deep" | "rem" | "asleep" | "out_of_bed";

export interface CanonicalSleep extends CanonicalEventBase {
  isNap?: boolean;
  inBedS?: number | null;
  asleepS?: number | null;
  deepS?: number | null;
  lightS?: number | null;
  remS?: number | null;
  awakeS?: number | null;
  efficiencyPct?: number | null;
  latencyS?: number | null;
  stages?: Array<{ at: Date; stage: SleepStage }>;
  /** Provider's sleep score for the night, 0–100. */
  score?: number | null;
}

export interface CanonicalSample {
  metric: MetricCode;
  recordedAt: Date;
  utcOffsetSeconds?: number | null;
  windowSeconds?: number | null;
  value: number;
  /** A remark on a reading entered by hand. */
  note?: string | null;
  device?: SourceDevice;
}

/** A provider's own per-day total or average (e.g. Garmin daily steps), keyed by its calendar date. */
export interface CanonicalDailyValue {
  metric: MetricCode;
  localDate: string;
  sum?: number | null;
  avg?: number | null;
  min?: number | null;
  max?: number | null;
  last?: number | null;
  device?: SourceDevice;
}

export interface CanonicalScore {
  kind: "sleep" | "readiness" | "recovery" | "strain" | "stress" | "body_battery" | "activity";
  localDate: string;
  value: number;
  scaleMax?: number | null;
  qualifier?: string | null;
  components?: Record<string, number>;
  device?: SourceDevice;
}

/**
 * A menstrual cycle, identified by the local date its period started. Only what the
 * user or device recorded: forecasts of future cycles are not canonical records.
 */
export interface CanonicalCycle {
  startDate: string;
  periodLengthDays?: number | null;
  /** Length of the finished cycle; null while it is still running. */
  cycleLengthDays?: number | null;
  /** The provider's estimate for a cycle that is still running. */
  predictedCycleLengthDays?: number | null;
  device?: SourceDevice;
}

export interface CanonicalBatch {
  workouts?: CanonicalWorkout[];
  cycles?: CanonicalCycle[];
  sleeps?: CanonicalSleep[];
  samples?: CanonicalSample[];
  dailyValues?: CanonicalDailyValue[];
  scores?: CanonicalScore[];
}
