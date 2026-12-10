import { KG_PER_LB } from "./body.js";
import type { PrescribedSet, StrengthPrescription } from "./strength-plan.js";

/**
 * Lifter maxes: the one-repetition maximum the user works from for an exercise, and the share
 * of it used as a training max. Planned sets with a `load` take their weight from these.
 */

export const DEFAULT_TRAINING_MAX_PCT = 90;
/** Default weight step: what plates allow in most gyms. */
export const DEFAULT_WEIGHT_STEP_KG = 2.5;
export const DEFAULT_WEIGHT_STEP_LB = 5;

export interface LiftMax {
  exerciseId: string;
  oneRepMaxKg: number;
  /** Percent of the one-rep max used as the training max. */
  trainingMaxPct: number;
}

/** The training max in kilograms. */
export function trainingMaxKg(max: Pick<LiftMax, "oneRepMaxKg" | "trainingMaxPct">): number {
  return (max.oneRepMaxKg * max.trainingMaxPct) / 100;
}

/** The user's weight step in kilograms: their own, else 2.5 kg or 5 lb by the unit they weigh in. */
export function weightStepKg(stepKg: number | null | undefined, unit: "kg" | "lb"): number {
  if (stepKg && stepKg > 0) return stepKg;
  return unit === "lb" ? DEFAULT_WEIGHT_STEP_LB * KG_PER_LB : DEFAULT_WEIGHT_STEP_KG;
}

/** Rounds to the nearest step (never below one step for a positive weight), to grams. */
export function roundToStep(kg: number, stepKg: number): number {
  if (!(kg > 0)) return 0;
  const steps = Math.max(1, Math.round(kg / stepKg));
  return Math.round(steps * stepKg * 1000) / 1000;
}

/** The weight a load asks for, or null when there is no max to work from. */
export function loadWeightKg(load: NonNullable<PrescribedSet["load"]>, max: LiftMax | undefined, stepKg: number): number | null {
  if (!max) return null;
  const base = load.basis === "trainingMax" ? trainingMaxKg(max) : max.oneRepMaxKg;
  return roundToStep((base * load.percent) / 100, stepKg);
}

/** The ids whose maxes a prescription asks for. */
export function loadExerciseIds(exercises: StrengthPrescription): string[] {
  const ids = new Set<string>();
  for (const exercise of exercises) for (const set of exercise.sets) if (set.load) ids.add(set.load.exerciseId ?? exercise.exerciseId ?? "");
  ids.delete("");
  return [...ids];
}

/**
 * Fills in weightKg for every set with a load whose max is known. Sets without a max keep the
 * weight they had. Returns the prescription unchanged (same object) when nothing changes.
 */
export function applyLoads(exercises: StrengthPrescription, maxOf: (exerciseId: string) => LiftMax | undefined, stepKg: number): StrengthPrescription {
  let changed = false;
  const next = exercises.map((exercise) => {
    const sets = exercise.sets.map((set) => {
      if (!set.load) return set;
      const id = set.load.exerciseId ?? exercise.exerciseId;
      const weight = id ? loadWeightKg(set.load, maxOf(id), stepKg) : null;
      if (weight === null || weight === set.weightKg) return set;
      changed = true;
      return { ...set, weightKg: weight };
    });
    return sets.some((set, index) => set !== exercise.sets[index]) ? { ...exercise, sets } : exercise;
  });
  return changed ? next : exercises;
}

/** "75% TM", "80% 1RM". */
export function loadLabel(load: NonNullable<PrescribedSet["load"]>): string {
  return `${Math.round(load.percent * 10) / 10}% ${load.basis === "trainingMax" ? "TM" : "1RM"}`;
}
