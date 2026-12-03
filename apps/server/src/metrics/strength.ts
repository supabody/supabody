/**
 * Strength-training arithmetic: estimated one-repetition maximum and volume.
 * Both use only sets with an external load (a bar, dumbbells, a machine stack):
 * for bodyweight, weighted-bodyweight and assisted sets the load moved depends
 * on body weight, which a set does not record.
 */
export const SET_TYPES = ["warm_up", "normal", "drop", "failure"] as const;
export type SetType = (typeof SET_TYPES)[number];

/**
 * What `weightKg` means for a set.
 * external: the load lifted. bodyweight: no added load (weightKg is null).
 * weighted_bodyweight: load added to body weight. assisted: load taken off body weight.
 */
export const LOAD_TYPES = ["external", "bodyweight", "weighted_bodyweight", "assisted"] as const;
export type LoadType = (typeof LOAD_TYPES)[number];

export interface SetValues {
  setType: SetType;
  loadType: LoadType;
  reps: number | null;
  weightKg: number | null;
  durationS: number | null;
}

export const ONE_RM_FORMULA = "epley";
/** Beyond this many repetitions the estimate is too loose to report. */
const MAX_REPS_FOR_ESTIMATE = 12;

/** Estimated one-repetition maximum by the Epley formula: weight × (1 + reps / 30); one repetition is the weight itself. */
export function epleyOneRepMax(weightKg: number, reps: number): number | null {
  if (!(weightKg > 0) || !Number.isInteger(reps) || reps < 1 || reps > MAX_REPS_FOR_ESTIMATE) return null;
  return reps === 1 ? weightKg : weightKg * (1 + reps / 30);
}

const round1 = (value: number) => Math.round(value * 10) / 10;

export interface ExerciseSessionSummary {
  /** Sets that count as work (everything except warm-ups). */
  workSets: number;
  totalReps: number | null;
  /** The work set with the highest estimated one-repetition maximum; without one, the heaviest. */
  bestSet: { weightKg: number; reps: number | null } | null;
  estimatedOneRepMaxKg: number | null;
  /** Sum of weight × repetitions over work sets with an external load. */
  volumeKg: number | null;
  maxReps: number | null;
  /** Longest timed set, in seconds. */
  longestSetS: number | null;
}

/** Summary of one exercise in one workout. Values that the sets do not support are null, not zero. */
export function summariseSets(sets: readonly SetValues[]): ExerciseSessionSummary {
  const work = sets.filter((set) => set.setType !== "warm_up");
  let bestSet: ExerciseSessionSummary["bestSet"] = null;
  let bestEstimate: number | null = null;
  let volume: number | null = null;
  let totalReps: number | null = null;
  let maxReps: number | null = null;
  let longest: number | null = null;
  for (const set of work) {
    if (set.reps !== null) {
      totalReps = (totalReps ?? 0) + set.reps;
      if (maxReps === null || set.reps > maxReps) maxReps = set.reps;
    }
    // A duration counts as a timed set only when the set has no repetitions (a plank, a carry).
    if (set.reps === null && set.durationS !== null && (longest === null || set.durationS > longest)) longest = set.durationS;
    if (set.loadType !== "external" || set.weightKg === null || !(set.weightKg > 0)) continue;
    if (set.reps !== null) volume = (volume ?? 0) + set.weightKg * set.reps;
    const estimate = set.reps === null ? null : epleyOneRepMax(set.weightKg, set.reps);
    if (estimate !== null) {
      if (bestEstimate === null || estimate > bestEstimate) {
        bestEstimate = estimate;
        bestSet = { weightKg: set.weightKg, reps: set.reps };
      }
    } else if (bestEstimate === null && (bestSet === null || set.weightKg > bestSet.weightKg)) {
      bestSet = { weightKg: set.weightKg, reps: set.reps };
    }
  }
  return {
    workSets: work.length,
    totalReps,
    bestSet,
    estimatedOneRepMaxKg: bestEstimate === null ? null : round1(bestEstimate),
    volumeKg: volume === null ? null : round1(volume),
    maxReps,
    longestSetS: longest,
  };
}
