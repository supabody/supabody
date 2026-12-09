import { z } from "zod";

/**
 * The exercise library: a fixed vocabulary shared by the server, the web app and the assistant tools.
 * The data itself ships with the server (apps/server/data/exercises); see THIRD_PARTY_NOTICES.md for its sources and licences.
 */

/** How the sets of an exercise are logged. */
export const TRACKING_TYPES = ["weight_reps", "bodyweight_reps", "duration", "weight_duration", "distance", "weight_distance", "distance_duration"] as const;
export type TrackingType = (typeof TRACKING_TYPES)[number];

/** Muscles, in the wording of the core library. */
export const MUSCLES = [
  "abdominals", "abductors", "adductors", "biceps", "calves", "chest", "forearms", "glutes", "hamstrings",
  "lats", "lower back", "middle back", "neck", "quadriceps", "shoulders", "traps", "triceps",
] as const;
export type Muscle = (typeof MUSCLES)[number];

/** Coarse groups shown as an exercise's label and used for weekly sets per muscle group. */
export const MUSCLE_GROUPS = ["chest", "back", "shoulders", "arms", "legs", "core", "full_body"] as const;
export type MuscleGroup = (typeof MUSCLE_GROUPS)[number];

const GROUP_OF_MUSCLE: Record<Muscle, MuscleGroup> = {
  abdominals: "core", abductors: "legs", adductors: "legs", biceps: "arms", calves: "legs", chest: "chest", forearms: "arms",
  glutes: "legs", hamstrings: "legs", lats: "back", "lower back": "back", "middle back": "back", neck: "shoulders",
  quadriceps: "legs", shoulders: "shoulders", traps: "back", triceps: "arms",
};

export function muscleGroupOf(muscle: Muscle): MuscleGroup {
  return GROUP_OF_MUSCLE[muscle];
}

export const EQUIPMENT = [
  "barbell", "dumbbell", "kettlebell", "cable", "machine", "bodyweight", "band", "ez_bar",
  "medicine_ball", "exercise_ball", "foam_roll", "pull_up_bar", "bench", "other",
] as const;
export type Equipment = (typeof EQUIPMENT)[number];

export const EXERCISE_CATEGORIES = ["strength", "stretching", "plyometrics", "powerlifting", "olympic_weightlifting", "strongman", "cardio"] as const;
export type ExerciseCategory = (typeof EXERCISE_CATEGORIES)[number];

/** Where a library entry comes from: the public-domain core set or wger.de (CC-BY-SA per record). */
export const EXERCISE_SOURCES = ["core", "wger"] as const;
export type ExerciseSource = (typeof EXERCISE_SOURCES)[number];

const credit = z.object({
  /** Short licence name, e.g. "CC-BY-SA 4", "Unlicense". */
  licence: z.string(),
  licenceUrl: z.string().nullable(),
  /** Authors to credit, as the source names them. Empty when the source names none. */
  authors: z.array(z.string()),
  /** Page the item came from. */
  sourceUrl: z.string().nullable(),
  /** The original this item was adapted from, when the source names one. */
  basedOn: z.string().nullable().default(null),
  /** What we changed, for share-alike licences. Null when unchanged. */
  changes: z.string().nullable(),
});
export type ExerciseCredit = z.infer<typeof credit>;

export const exerciseMediaSchema = z.object({
  kind: z.enum(["image", "video"]),
  /** For images: a path under /exercise-media/. For videos: the source's own URL (videos are linked, not copied). */
  url: z.string(),
  credit,
});
export type ExerciseMedia = z.infer<typeof exerciseMediaSchema>;

/** One entry of the shipped library files. */
export const libraryExerciseSchema = z.object({
  id: z.string().min(1).max(120),
  source: z.enum(EXERCISE_SOURCES),
  name: z.string().min(1),
  aliases: z.array(z.string()),
  primaryMuscles: z.array(z.enum(MUSCLES)),
  secondaryMuscles: z.array(z.enum(MUSCLES)),
  muscleGroup: z.enum(MUSCLE_GROUPS),
  /** Null when the source does not say. */
  equipment: z.enum(EQUIPMENT).nullable(),
  category: z.enum(EXERCISE_CATEGORIES),
  level: z.enum(["beginner", "intermediate", "expert"]).nullable(),
  force: z.enum(["push", "pull", "static"]).nullable(),
  mechanic: z.enum(["compound", "isolation"]).nullable(),
  trackingType: z.enum(TRACKING_TYPES),
  instructions: z.array(z.string()),
  /** Licence and authors of the text and data of this entry. */
  credit,
  media: z.array(exerciseMediaSchema),
});
export type LibraryExercise = z.infer<typeof libraryExerciseSchema>;
