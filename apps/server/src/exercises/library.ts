import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type ExerciseMedia, type LibraryExercise, libraryExerciseSchema, exerciseMediaSchema } from "@supabody/shared";
import { z } from "zod";

/**
 * The exercise library shipped with the server, loaded once into memory: it is static
 * reference data (about 1,500 entries), so search runs here rather than in SQL. The same
 * entries are mirrored into the exercises table at startup (db/migrate.ts) for SQL and exports.
 */

/** Finds data/exercises both from source (src/exercises) and from the bundle (dist). */
export function exerciseDataDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, "../../data/exercises"), path.join(here, "../data/exercises")]) {
    if (existsSync(path.join(candidate, "overrides.json"))) return candidate;
  }
  throw new Error("Could not find the exercise data folder (data/exercises)");
}

const coreFile = z.object({ exercises: z.array(libraryExerciseSchema) });
const wgerFile = z.object({ exercises: z.array(libraryExerciseSchema), coreMedia: z.record(z.string(), z.array(exerciseMediaSchema)) });

export interface ExerciseLibrary {
  all: LibraryExercise[];
  byId: Map<string, LibraryExercise>;
}

let cached: ExerciseLibrary | undefined;

export function exerciseLibrary(): ExerciseLibrary {
  if (cached) return cached;
  const dir = exerciseDataDir();
  const read = (file: string) => (existsSync(path.join(dir, file)) ? JSON.parse(readFileSync(path.join(dir, file), "utf8")) : { exercises: [], coreMedia: {} });
  const core = coreFile.parse(read("core/exercises.json")).exercises;
  const wger = wgerFile.parse(read("wger/exercises.json"));
  // An image whose download failed is left out rather than shown broken.
  const present = (media: ExerciseMedia) => media.kind !== "image" || existsSync(path.join(dir, "wger/media", media.url.replace(/^\/exercise-media\//, "")));
  const all = [
    ...core.map((entry) => ({ ...entry, media: (wger.coreMedia[entry.id] ?? []).filter(present) })),
    ...wger.exercises.map((entry) => ({ ...entry, media: entry.media.filter(present) })),
  ];
  cached = { all, byId: new Map(all.map((entry) => [entry.id.toLowerCase(), entry])) };
  return cached;
}

/** For tests: use this library instead of the shipped files. */
export function setExerciseLibrary(all: LibraryExercise[] | undefined): void {
  cached = all && { all, byId: new Map(all.map((entry) => [entry.id.toLowerCase(), entry])) };
}

export function findLibraryExercise(id: string): LibraryExercise | undefined {
  return exerciseLibrary().byId.get(id.toLowerCase());
}

/** The folder served at /exercise-media/. */
export function exerciseMediaDir(): string {
  return path.join(exerciseDataDir(), "wger/media");
}

// ---------------------------------------------------------------- search

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word));

/**
 * How well a name answers a query, 0 to 1. Every query word must start a word of the name
 * (so "db row" finds nothing, "dumbbell row" finds "One-Arm Dumbbell Row"); fewer extra words rank higher.
 */
export function nameScore(query: string, name: string): number {
  const q = words(query);
  const n = words(name);
  if (q.length === 0 || n.length === 0) return 0;
  if (q.join(" ") === n.join(" ")) return 1;
  let matched = 0;
  for (const word of q) {
    if (n.some((candidate) => candidate === word)) matched += 1;
    else if (word.length >= 3 && n.some((candidate) => candidate.startsWith(word))) matched += 0.8;
    else return 0;
  }
  const coverage = matched / q.length;
  const extra = Math.max(0, n.length - q.length);
  return Math.max(0.05, 0.9 * coverage - 0.06 * extra);
}

export interface LibraryHit {
  exercise: LibraryExercise;
  score: number;
}

export function searchLibrary(query: string, limit = 15): LibraryHit[] {
  const hits: LibraryHit[] = [];
  for (const exercise of exerciseLibrary().all) {
    const score = Math.max(nameScore(query, exercise.name), ...exercise.aliases.map((alias) => nameScore(query, alias) * 0.98));
    if (score > 0) hits.push({ exercise, score });
  }
  // Core entries first on a tie: they have the fuller data (level, force, mechanic).
  return hits.sort((a, b) => b.score - a.score || Number(a.exercise.source !== "core") - Number(b.exercise.source !== "core") || a.exercise.name.length - b.exercise.name.length).slice(0, limit);
}
