import { z } from "zod";
import { EQUIPMENT, MUSCLE_GROUPS, TRACKING_TYPES } from "./exercises.js";
import { DEFAULT_REST_S, type PrescribedSet, type StrengthPrescription, prescribedSetSchema, trackingTypeOf } from "./strength-plan.js";

/**
 * A strength workout being done in the web app: the exercises with every set as planned and as
 * logged so far. The app sends the whole state after each change; the server keeps it until the
 * user finishes (it becomes an activity) or discards it.
 */

const key = z.string().min(1).max(40);
const weight = z.number().min(0).max(1000).nullable();

export const sessionSetSchema = z.object({
  key,
  setType: z.enum(["warm_up", "normal"]),
  /** What the plan asked for; null for a set added at the gym. */
  planned: prescribedSetSchema.nullable(),
  weightKg: weight,
  reps: z.number().int().min(0).max(500).nullable(),
  durationS: z.number().int().min(0).max(36_000).nullable(),
  distanceM: z.number().int().min(0).max(100_000).nullable(),
  done: z.boolean(),
});
export type SessionSet = z.infer<typeof sessionSetSchema>;

export const sessionExerciseSchema = z.object({
  key,
  exerciseId: z.string().min(1).max(120).nullable(),
  name: z.string().min(1).max(120),
  /** The coach's cue from the plan. */
  note: z.string().max(300).nullable(),
  /** The user's own note, written at the gym. */
  userNote: z.string().max(500).nullable(),
  supersetGroup: z.string().regex(/^[A-Z]{1,3}$/).nullable(),
  restSeconds: z.number().int().min(0).max(1800),
  perSide: z.boolean(),
  trackingType: z.enum(TRACKING_TYPES),
  muscleGroup: z.enum(MUSCLE_GROUPS).nullable(),
  equipment: z.enum(EQUIPMENT).nullable(),
  sets: z.array(sessionSetSchema).max(30),
});
export type SessionExercise = z.infer<typeof sessionExerciseSchema>;

export const sessionStateSchema = z.object({ exercises: z.array(sessionExerciseSchema).max(40) });
export type SessionState = z.infer<typeof sessionStateSchema>;

/** How the workout felt, as the finish screen asks it; stored as the activity's feel (1 awful … 5 great). */
export const SESSION_RATINGS = ["bad", "ok", "good", "great"] as const;
export type SessionRating = (typeof SESSION_RATINGS)[number];
export const FEEL_OF_RATING: Record<SessionRating, number> = { bad: 2, ok: 3, good: 4, great: 5 };

export interface StrengthSessionView {
  id: string;
  plannedWorkoutId: string | null;
  name: string;
  startedAt: string;
  status: "in_progress" | "finished" | "discarded";
  version: number;
  state: SessionState;
  activityId: string | null;
}

let counter = 0;
/** A short key, unique within a session. */
export function newKey(prefix = "k"): string {
  counter = (counter + 1) % 1_000_000;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** A fresh set, prefilled with what the plan asks for. */
export function sessionSetFrom(planned: PrescribedSet | null, previous?: SessionSet): SessionSet {
  return {
    key: newKey("s"),
    setType: planned?.setType ?? "normal",
    planned,
    weightKg: planned?.weightKg ?? previous?.weightKg ?? null,
    reps: planned?.reps ?? previous?.reps ?? null,
    durationS: planned?.durationS ?? previous?.durationS ?? null,
    distanceM: planned?.distanceM ?? previous?.distanceM ?? null,
    done: false,
  };
}

/** The state a session starts from: the plan's exercises with every set still to do. */
export function sessionFromPrescription(exercises: StrengthPrescription): SessionState {
  return {
    exercises: exercises.map((exercise) => ({
      key: newKey("e"),
      exerciseId: exercise.exerciseId ?? null,
      name: exercise.name,
      note: exercise.note ?? null,
      userNote: null,
      supersetGroup: exercise.supersetGroup?.toUpperCase() ?? null,
      restSeconds: exercise.restSeconds ?? DEFAULT_REST_S,
      perSide: exercise.perSide ?? false,
      trackingType: trackingTypeOf(exercise),
      muscleGroup: exercise.muscleGroup ?? null,
      equipment: exercise.equipment ?? null,
      sets: exercise.sets.map((set) => sessionSetFrom(set)),
    })),
  };
}

export function sessionCounts(state: SessionState): { sets: number; done: number } {
  const sets = state.exercises.flatMap((exercise) => exercise.sets);
  return { sets: sets.length, done: sets.filter((set) => set.done).length };
}
