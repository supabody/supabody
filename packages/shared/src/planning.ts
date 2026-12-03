import { z } from "zod";
import { sportSchema, subSportSchema } from "./sports.js";

/**
 * Structured workouts: a template is a list of blocks, a block is a list of
 * steps done `repeat` times. The vocabulary follows Terra's planned-workout
 * model and the FIT workout profile, so a template can be sent to devices.
 */
export const STEP_INTENSITIES = ["warmup", "active", "recovery", "rest", "cooldown"] as const;
export const STEP_END_TYPES = ["time", "distance", "lap_button", "open", "reps"] as const;
export const TARGET_METRICS = ["power", "heart_rate", "pace", "cadence", "rpe"] as const;
export const TARGET_UNITS = ["absolute", "percent_threshold", "zone"] as const;
export const SWIM_STROKES = ["freestyle", "backstroke", "breaststroke", "butterfly", "drill", "mixed", "im", "any"] as const;
export const SWIM_EQUIPMENT = ["fins", "kickboard", "paddles", "pull_buoy", "snorkel"] as const;

export const stepTargetSchema = z
  .object({
    metric: z.enum(TARGET_METRICS).describe("What to hold: power, heart_rate, pace, cadence or rpe."),
    unit: z
      .enum(TARGET_UNITS)
      .describe(
        "absolute = watts, beats per minute, metres per second (pace), rpm (cadence) or 1–10 (rpe). percent_threshold = percent of FTP, of threshold heart rate or of threshold speed. zone = zone number, 1 is the easiest.",
      ),
    low: z.number().positive().max(2000).describe("Lower bound, or the single value."),
    high: z.number().positive().max(2000).optional().describe("Upper bound. Leave out for a single value."),
  })
  .refine((target) => target.high === undefined || target.high >= target.low, "high must not be below low")
  .refine((target) => target.unit === "absolute" || (target.metric !== "cadence" && target.metric !== "rpe"), "cadence and rpe targets must be absolute")
  .refine((target) => target.metric !== "rpe" || (target.high ?? target.low) <= 10, "rpe is on a 1–10 scale")
  .refine((target) => target.unit !== "zone" || (Number.isInteger(target.low) && (target.high === undefined || Number.isInteger(target.high)) && (target.high ?? target.low) <= 10), "zone must be a whole number from 1 to 10");
export type StepTarget = z.infer<typeof stepTargetSchema>;

export const workoutStepSchema = z
  .object({
    name: z.string().min(1).max(80).optional().describe("Short label, e.g. \"Threshold\"."),
    intensity: z.enum(STEP_INTENSITIES).optional().describe("warmup, active (default), recovery, rest or cooldown."),
    endType: z.enum(STEP_END_TYPES).describe("What ends the step: time, distance, lap_button (athlete presses lap), open (no set end) or reps (strength)."),
    endValue: z.number().positive().max(1_000_000).optional().describe("Seconds for time, metres for distance, repetitions for reps. Leave out for lap_button and open."),
    estimatedSeconds: z.number().positive().max(86_400).optional().describe("Expected length of a step that does not end on time, used for totals."),
    targets: z.array(stepTargetSchema).max(3).optional().describe("Targets to hold; the first is the main one. Leave out for a free step."),
    notes: z.string().min(1).max(500).optional().describe("Cue shown to the athlete."),
    swim: z
      .object({ stroke: z.enum(SWIM_STROKES).optional(), equipment: z.array(z.enum(SWIM_EQUIPMENT)).max(5).optional() })
      .optional()
      .describe("Swim details."),
    strength: z
      .object({
        exercise: z.string().min(1).max(80).describe("Exercise name, e.g. \"Back squat\"."),
        weightKg: z.number().min(0).max(1000).optional().describe("Load in kilograms. Leave out for bodyweight."),
        repsInReserve: z.number().int().min(0).max(10).optional(),
      })
      .optional()
      .describe("Strength details. Use endType reps with the repetitions per set; the block's repeat is the number of sets."),
  })
  .refine((step) => (step.endType === "lap_button" || step.endType === "open") === (step.endValue === undefined), "endValue is required for time, distance and reps, and must be left out for lap_button and open");
export type WorkoutStep = z.infer<typeof workoutStepSchema>;

export const workoutBlockSchema = z.object({
  name: z.string().min(1).max(80).optional().describe("Label, e.g. \"Main set\"."),
  repeat: z.number().int().min(1).max(99).optional().describe("How many times the steps are done in a row (default 1)."),
  steps: z.array(workoutStepSchema).min(1).max(20),
});
export type WorkoutBlock = z.infer<typeof workoutBlockSchema>;

export const workoutStructureSchema = z.array(workoutBlockSchema).min(1).max(30);

export const WORKOUT_ENVIRONMENTS = ["indoor", "outdoor"] as const;
export const PLANNED_STATUSES = ["planned", "completed", "skipped", "missed"] as const;
export type PlannedStatus = (typeof PLANNED_STATUSES)[number];
export const GOAL_PRIORITIES = ["A", "B", "C"] as const;
export const PLAN_STATUSES = ["active", "completed", "archived"] as const;

export { sportSchema as plannedSportSchema, subSportSchema as plannedSubSportSchema };

/** One step as it will be done, after repeats are written out. */
export interface FlatStep extends WorkoutStep {
  blockIndex: number;
  /** 1-based round within the block. */
  round: number;
  rounds: number;
}

export function flattenBlocks(blocks: WorkoutBlock[]): FlatStep[] {
  const flat: FlatStep[] = [];
  blocks.forEach((block, blockIndex) => {
    const rounds = block.repeat ?? 1;
    for (let round = 1; round <= rounds; round++) for (const step of block.steps) flat.push({ ...step, blockIndex, round, rounds });
  });
  return flat;
}

export interface WorkoutThresholds {
  ftpW?: number | null;
  thresholdHrBpm?: number | null;
  thresholdPaceMps?: number | null;
}

/**
 * A target's intensity as a fraction of threshold (1 = at threshold), or null
 * when it cannot be told: zones, cadence, or absolute values without a threshold.
 * RPE is read on a rough scale where 7 of 10 is threshold effort.
 */
export function targetIntensity(target: StepTarget, thresholds: WorkoutThresholds): number | null {
  const mid = (target.low + (target.high ?? target.low)) / 2;
  if (target.metric === "cadence") return null;
  if (target.metric === "rpe") return mid / 7;
  if (target.unit === "percent_threshold") return mid / 100;
  if (target.unit === "zone") return null;
  const threshold = target.metric === "power" ? thresholds.ftpW : target.metric === "heart_rate" ? thresholds.thresholdHrBpm : thresholds.thresholdPaceMps;
  return threshold ? mid / threshold : null;
}

const DEFAULT_INTENSITY: Record<(typeof STEP_INTENSITIES)[number], number> = { warmup: 0.6, active: 0.8, recovery: 0.5, rest: 0.4, cooldown: 0.55 };

/** Seconds a step is expected to take, or null when that cannot be told. */
export function stepSeconds(step: WorkoutStep, thresholds: WorkoutThresholds = {}): number | null {
  if (step.endType === "time") return step.endValue!;
  if (step.estimatedSeconds !== undefined) return step.estimatedSeconds;
  if (step.endType === "distance") {
    const pace = step.targets?.find((target) => target.metric === "pace");
    if (!pace) return null;
    const mid = (pace.low + (pace.high ?? pace.low)) / 2;
    const speed = pace.unit === "absolute" ? mid : pace.unit === "percent_threshold" && thresholds.thresholdPaceMps ? (mid / 100) * thresholds.thresholdPaceMps : null;
    return speed ? step.endValue! / speed : null;
  }
  return null;
}

export interface WorkoutEstimate {
  durationS: number | null;
  distanceM: number | null;
  /** Training stress (100 = one hour at threshold). */
  load: number | null;
}

/**
 * Totals of a structured workout. Duration is null when any step has no known
 * length; distance counts only distance steps and is null when there are none.
 * Load uses each step's main target as a fraction of threshold, falling back to
 * a typical value for its intensity type.
 */
export function estimateWorkout(blocks: WorkoutBlock[], thresholds: WorkoutThresholds = {}): WorkoutEstimate {
  let duration: number | null = 0;
  let distance = 0;
  let load = 0;
  for (const step of flattenBlocks(blocks)) {
    const seconds = stepSeconds(step, thresholds);
    if (step.endType === "distance") distance += step.endValue!;
    if (seconds === null) {
      duration = null;
      continue;
    }
    if (duration !== null) duration += seconds;
    const main = step.targets?.find((target) => target.metric !== "cadence");
    const intensity = (main ? targetIntensity(main, thresholds) : null) ?? DEFAULT_INTENSITY[step.intensity ?? "active"];
    load += (seconds / 3600) * intensity * intensity * 100;
  }
  return {
    durationS: duration === null ? null : Math.round(duration),
    distanceM: distance > 0 ? Math.round(distance) : null,
    load: duration === null || duration === 0 ? null : Math.round(load),
  };
}
