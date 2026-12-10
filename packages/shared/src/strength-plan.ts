import { z } from "zod";
import { EQUIPMENT, MUSCLE_GROUPS, TRACKING_TYPES, type TrackingType } from "./exercises.js";
import { type WorkoutBlock, type WorkoutStep, flattenBlocks } from "./planning.js";

/**
 * A strength workout as prescribed set by set: what the gym screen shows and logs against.
 * Saved with a workout template; the same workout is also written as blocks and steps
 * (strengthToBlocks) so devices, calendars, totals and checks keep working unchanged.
 */

const half = (value: number) => Number.isInteger(value * 2);

export const prescribedSetSchema = z
  .object({
    setType: z.enum(["warm_up", "normal"]).optional().describe("warm_up or normal (default)."),
    reps: z.number().int().min(1).max(100).optional().describe("Repetitions, or the low end of a range with repsMax."),
    repsMax: z.number().int().min(1).max(100).optional().describe("High end of a rep range, e.g. reps 8 and repsMax 12."),
    amrap: z.boolean().optional().describe("As many repetitions as possible."),
    weightKg: z.number().min(0).max(1000).optional().describe("Load in kilograms (per hand for dumbbells, as the user counts it). Leave out for bodyweight."),
    durationS: z.number().int().min(1).max(7200).optional().describe("For timed sets (a plank, a carry for time)."),
    distanceM: z.number().int().min(1).max(99_999).optional().describe("For distance sets (sled push, farmer's walk, row)."),
    target: z
      .object({
        scale: z.enum(["rpe", "rir"]).describe("rpe (1–10) or rir (repetitions in reserve)."),
        value: z.number().min(0).max(10).refine(half, "Use steps of 0.5"),
        max: z.number().min(0).max(10).refine(half, "Use steps of 0.5").optional().describe("Upper end of a range."),
      })
      .optional()
      .describe("Effort target for the set."),
    load: z
      .object({
        percent: z.number().min(20).max(120).describe("Percent of the max, e.g. 75."),
        basis: z.enum(["oneRepMax", "trainingMax"]).describe("trainingMax: a share of the one-rep max (90% unless the user set another)."),
        exerciseId: z.string().min(1).max(120).optional().describe("Whose max to use, when not this exercise's own (e.g. a pause squat from the back squat max)."),
      })
      .optional()
      .describe("Weight as a percent of the user's max for the exercise (update_max). Supabody works out weightKg, rounded to the user's weight step, and updates it when the max changes. Without a max on record the set keeps weightKg as given (or none)."),
  })
  .refine((set) => set.reps !== undefined || set.amrap || set.durationS !== undefined || set.distanceM !== undefined, "Each set needs reps, amrap, durationS or distanceM")
  .refine((set) => set.repsMax === undefined || (set.reps !== undefined && set.repsMax >= set.reps), "repsMax needs reps and must not be below it")
  .refine((set) => !set.target || set.target.max === undefined || set.target.max >= set.target.value, "target.max must not be below target.value");
export type PrescribedSet = z.infer<typeof prescribedSetSchema>;

export const prescribedExerciseSchema = z.object({
  exerciseId: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe("Library id from search_exercises. For an exercise not in the library, leave out (or use its name in snake_case); the name is kept as the user's own exercise."),
  name: z.string().min(1).max(120).describe("Plain exercise name shown to the user. Cues go in note."),
  note: z.string().min(1).max(300).optional().describe("A short form cue, e.g. \"Chest up, 3 s down\"."),
  supersetGroup: z
    .string()
    .regex(/^[A-Za-z]{1,3}$/, "Use a letter, e.g. A")
    .optional()
    .describe("Adjacent exercises with the same letter are done as a superset (one set of each, then rest)."),
  restSeconds: z.number().int().min(0).max(1800).optional().describe("Rest after each set (after each round for a superset). Default 90."),
  perSide: z.boolean().optional().describe("Reps and times are per side."),
  trackingType: z.enum(TRACKING_TYPES).optional().describe("How sets are logged. Taken from the library when left out."),
  muscleGroup: z.enum(MUSCLE_GROUPS).optional().describe("For an exercise not in the library."),
  equipment: z.enum(EQUIPMENT).optional().describe("For an exercise not in the library."),
  sets: z.array(prescribedSetSchema).min(1).max(20).describe("The sets in order, one entry per set."),
});
export type PrescribedExercise = z.infer<typeof prescribedExerciseSchema>;

export const MAX_PRESCRIBED_SETS = 80;

export const strengthPrescriptionSchema = z
  .array(prescribedExerciseSchema)
  .min(1)
  .max(30)
  .superRefine((exercises, issues) => {
    const total = exercises.reduce((sum, exercise) => sum + exercise.sets.length, 0);
    if (total > MAX_PRESCRIBED_SETS) issues.addIssue({ code: "custom", message: `At most ${MAX_PRESCRIBED_SETS} sets in one workout (this has ${total}).` });
    const seen = new Set<string>();
    exercises.forEach((exercise, index) => {
      const group = exercise.supersetGroup?.toUpperCase();
      if (!group) return;
      const previous = exercises[index - 1]?.supersetGroup?.toUpperCase();
      const next = exercises[index + 1]?.supersetGroup?.toUpperCase();
      if (previous !== group && seen.has(group)) issues.addIssue({ code: "custom", message: `Superset ${group}: its exercises must be next to each other.` });
      if (previous !== group && next !== group) issues.addIssue({ code: "custom", message: `Superset ${group} needs at least two exercises next to each other.` });
      seen.add(group);
    });
  });
export type StrengthPrescription = z.infer<typeof strengthPrescriptionSchema>;

export const DEFAULT_REST_S = 90;
/** Moving from one exercise of a superset to the next. */
const SUPERSET_SWITCH_S = 15;

/** Rough seconds a set takes to do, not counting rest. */
export function setSeconds(set: PrescribedSet, perSide = false): number {
  const sides = perSide ? 2 : 1;
  if (set.durationS !== undefined) return set.durationS * sides;
  if (set.distanceM !== undefined) return Math.max(20, set.distanceM / 1.2);
  const reps = set.amrap ? Math.max(set.reps ?? 0, 12) : set.repsMax ?? set.reps ?? 10;
  return Math.max(20, reps * 3.5 * sides + 10);
}

/** Exercises grouped as they are done: a single exercise, or the members of one superset. */
export function strengthGroups(exercises: StrengthPrescription): PrescribedExercise[][] {
  const groups: PrescribedExercise[][] = [];
  for (const exercise of exercises) {
    const last = groups.at(-1);
    const group = exercise.supersetGroup?.toUpperCase();
    if (last && group && last[0]!.supersetGroup?.toUpperCase() === group) last.push(exercise);
    else groups.push([exercise]);
  }
  return groups;
}

export function countSets(exercises: StrengthPrescription): number {
  return exercises.reduce((sum, exercise) => sum + exercise.sets.length, 0);
}

function setStep(exercise: PrescribedExercise, set: PrescribedSet, withNote: boolean): WorkoutStep {
  const end: Pick<WorkoutStep, "endType" | "endValue"> =
    set.durationS !== undefined
      ? { endType: "time", endValue: set.durationS * (exercise.perSide ? 2 : 1) }
      : set.reps !== undefined && !set.amrap
        ? { endType: "reps", endValue: set.reps * (exercise.perSide ? 2 : 1) }
        : set.distanceM !== undefined
          ? { endType: "distance", endValue: set.distanceM }
          : { endType: "open" };
  return {
    name: exercise.name.slice(0, 80),
    intensity: set.setType === "warm_up" ? "warmup" : "active",
    ...end,
    ...(end.endType === "time" ? {} : { estimatedSeconds: Math.round(setSeconds(set, exercise.perSide)) }),
    ...(set.target?.scale === "rpe" && set.target.value >= 1 ? { targets: [{ metric: "rpe" as const, unit: "absolute" as const, low: set.target.value, ...(set.target.max ? { high: set.target.max } : {}) }] } : {}),
    ...(withNote && exercise.note ? { notes: exercise.note } : {}),
    strength: {
      exercise: exercise.name.slice(0, 80),
      ...(set.weightKg !== undefined ? { weightKg: set.weightKg } : {}),
      ...(set.target?.scale === "rir" ? { repsInReserve: Math.round(set.target.value) } : {}),
    },
  };
}

/**
 * The prescription as blocks and steps: one round (a set, or one set of each superset
 * member) followed by its rest, with identical rounds folded into a repeat.
 */
export function strengthToBlocks(exercises: StrengthPrescription): WorkoutBlock[] {
  const blocks: WorkoutBlock[] = [];
  for (const group of strengthGroups(exercises)) {
    const rounds = Math.max(...group.map((exercise) => exercise.sets.length));
    const rest = group.at(-1)!.restSeconds ?? group[0]!.restSeconds ?? DEFAULT_REST_S;
    for (let round = 0; round < rounds; round++) {
      const steps: WorkoutStep[] = [];
      for (const [index, exercise] of group.entries()) {
        const set = exercise.sets[round];
        if (!set) continue;
        steps.push(setStep(exercise, set, round === 0));
        if (group.length > 1 && index < group.length - 1) steps.push({ name: "Switch", intensity: "rest", endType: "time", endValue: SUPERSET_SWITCH_S });
      }
      if (rest > 0) steps.push({ name: "Rest", intensity: "rest", endType: "time", endValue: rest });
      const name = group.length > 1 ? `Superset ${group[0]!.supersetGroup!.toUpperCase()}` : group[0]!.name.slice(0, 80);
      const previous = blocks.at(-1);
      // A note is only on a group's first round, so later rounds compare equal and fold together.
      if (previous && round > 0 && previous.name === name && JSON.stringify(previous.steps) === JSON.stringify(steps)) previous.repeat = (previous.repeat ?? 1) + 1;
      else blocks.push({ name, repeat: 1, steps });
    }
  }
  return blocks;
}

/**
 * Reads older plans, written as reps steps with strength details, as a prescription.
 * Null when the steps are not all strength sets and rests.
 */
export function prescriptionFromBlocks(blocks: WorkoutBlock[]): StrengthPrescription | null {
  const exercises: PrescribedExercise[] = [];
  let current: PrescribedExercise | null = null;
  for (const step of flattenBlocks(blocks)) {
    if (!step.strength) {
      if (step.intensity === "rest" || step.intensity === "recovery") {
        if (current && step.endType === "time" && step.endValue !== undefined && step.name !== "Switch") current.restSeconds = step.endValue;
        continue;
      }
      return null;
    }
    const set: PrescribedSet = {
      ...(step.intensity === "warmup" ? { setType: "warm_up" as const } : {}),
      ...(step.endType === "reps" ? { reps: step.endValue! } : step.endType === "time" ? { durationS: step.endValue! } : step.endType === "distance" ? { distanceM: step.endValue! } : { amrap: true }),
      ...(step.strength.weightKg !== undefined ? { weightKg: step.strength.weightKg } : {}),
      ...(step.strength.repsInReserve !== undefined ? { target: { scale: "rir" as const, value: step.strength.repsInReserve } } : {}),
    };
    const name = step.strength.exercise;
    // A name seen before comes back in the rounds of a superset, and in an exercise written as one block per set.
    const existing: PrescribedExercise | undefined = exercises.find((exercise) => exercise.name === name && exercise.sets.length < 20);
    if (existing) existing.sets.push(set);
    else exercises.push({ name, ...(step.notes ? { note: step.notes.slice(0, 300) } : {}), sets: [set] });
    current = existing ?? exercises.at(-1)!;
  }
  return exercises.length ? exercises : null;
}

/** The tracking type for a prescribed exercise: its own, else what its sets say. */
export function trackingTypeOf(exercise: PrescribedExercise): TrackingType {
  if (exercise.trackingType) return exercise.trackingType;
  const set = exercise.sets.find((candidate) => candidate.setType !== "warm_up") ?? exercise.sets[0]!;
  if (set.distanceM !== undefined) return set.weightKg ? "weight_distance" : "distance";
  if (set.durationS !== undefined) return set.weightKg ? "weight_duration" : "duration";
  return set.weightKg !== undefined || exercise.equipment === "barbell" || exercise.equipment === "dumbbell" ? "weight_reps" : "bodyweight_reps";
}
