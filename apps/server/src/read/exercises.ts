import type { LibraryExercise } from "@supabody/shared";
import type { Db } from "../db/client.js";
import { addDays } from "../ingest/time.js";
import { findLibraryExercise, nameScore, searchLibrary } from "../exercises/library.js";
import { listStrengthExercises } from "./training.js";

/** An exercise the user has logged, tied to a library entry when one fits. */
export interface RecentExercise {
  exerciseId: string;
  name: string;
  library: LibraryExercise | null;
  sessions: number;
  lastDate: string;
}

/**
 * The exercises in the user's strength workouts of the last year, newest first. The id is the
 * library id when the logged id or the exact name is in the library, else the logged id, else
 * the name in snake case (the id a custom exercise gets).
 */
export async function recentExercises(db: Db, userId: string, today: string): Promise<RecentExercise[]> {
  const rows = await listStrengthExercises(db, userId, addDays(today, -365), today);
  const seen = new Set<string>();
  const out: RecentExercise[] = [];
  for (const row of rows) {
    const library = (row.canonicalExerciseId ? findLibraryExercise(row.canonicalExerciseId) : undefined) ?? exactLibraryMatch(row.name);
    const exerciseId = library?.id ?? row.canonicalExerciseId ?? snakeCase(row.name);
    if (seen.has(exerciseId.toLowerCase())) continue;
    seen.add(exerciseId.toLowerCase());
    out.push({ exerciseId, name: row.name, library: library ?? null, sessions: row.sessions, lastDate: row.lastDate });
  }
  return out;
}

export function exactLibraryMatch(name: string): LibraryExercise | undefined {
  const [top] = searchLibrary(name, 1);
  return top && top.score === 1 ? top.exercise : undefined;
}

export const snakeCase = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);

/** What search and lookup return for one exercise. */
export function exerciseSummary(exercise: LibraryExercise) {
  return {
    exerciseId: exercise.id,
    name: exercise.name,
    muscleGroup: exercise.muscleGroup,
    primaryMuscles: exercise.primaryMuscles,
    equipment: exercise.equipment,
    trackingType: exercise.trackingType,
  };
}

/**
 * Resolves exercise names against the user's own recent exercises first, then the library.
 * A recent exercise matches when its name answers the query reasonably well.
 */
export async function searchExercises(db: Db, userId: string, today: string, queries: string[], limit = 15) {
  const recent = await recentExercises(db, userId, today);
  return queries.map((query) => {
    const results: Record<string, unknown>[] = [];
    const ids = new Set<string>();
    const recentHits = recent
      .map((exercise) => ({ exercise, score: Math.max(nameScore(query, exercise.name), exercise.library ? nameScore(query, exercise.library.name) : 0) }))
      .filter((hit) => hit.score >= 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
    for (const { exercise } of recentHits) {
      ids.add(exercise.exerciseId.toLowerCase());
      results.push({
        ...(exercise.library ? exerciseSummary(exercise.library) : { exerciseId: exercise.exerciseId }),
        name: exercise.name,
        source: "recent",
        lastDate: exercise.lastDate,
        sessions: exercise.sessions,
      });
    }
    for (const { exercise } of searchLibrary(query, limit)) {
      if (results.length >= limit) break;
      if (ids.has(exercise.id.toLowerCase())) continue;
      results.push({ ...exerciseSummary(exercise), source: "library" });
    }
    return {
      query,
      results,
      ...(results.length === 0
        ? { hint: `Nothing matches "${query}". Try fewer or more common words (e.g. "dumbbell row"). If it is not in the library, log it under its plain name; it is kept as the user's own exercise.` }
        : {}),
    };
  });
}

/** One exercise by id: a library entry with its full details, or one of the user's own exercises. */
export async function getExercise(db: Db, userId: string, today: string, id: string) {
  const library = findLibraryExercise(id);
  const recent = (await recentExercises(db, userId, today)).find((exercise) => exercise.exerciseId.toLowerCase() === id.toLowerCase());
  const history = recent ? { sessions: recent.sessions, lastDate: recent.lastDate, loggedAs: recent.name } : null;
  if (library) {
    const { id: exerciseId, credit, media, ...details } = library;
    return { found: true as const, exerciseId, ...details, credit, media, yourHistory: history };
  }
  if (recent) return { found: true as const, exerciseId: recent.exerciseId, source: "custom" as const, name: recent.name, yourHistory: history };
  return { found: false as const };
}
