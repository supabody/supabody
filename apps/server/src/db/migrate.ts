import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { METRIC_TYPES } from "@supabody/shared";
import { notInArray, sql } from "drizzle-orm";
import { createDb } from "./client.js";
import { exerciseLibrary } from "../exercises/library.js";
import { exercises, metricTypes } from "./schema/index.js";

/** Finds the migrations folder both from source (src/db) and from the bundle (dist). */
function migrationsFolder(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, "../../migrations"), path.join(here, "../migrations")]) {
    if (existsSync(path.join(candidate, "meta/_journal.json"))) return candidate;
  }
  throw new Error("Could not find the migrations folder");
}

export async function runMigrations(databaseUrl: string): Promise<void> {
  const { db, pool } = createDb(databaseUrl);
  try {
    await migrate(db, { migrationsFolder: migrationsFolder() });
    // The metric catalogue lives in code (packages/shared); the table mirrors it so SQL queries and exports can name metrics.
    await db
      .insert(metricTypes)
      .values(METRIC_TYPES.map(({ id, code, unit, kind, category, label }) => ({ id, code, unit, kind, category, label })))
      .onConflictDoUpdate({ target: metricTypes.id, set: { code: sql`excluded.code`, unit: sql`excluded.unit`, kind: sql`excluded.kind`, category: sql`excluded.category`, label: sql`excluded.label` } });
    await syncExerciseLibrary(db);
  } finally {
    await pool.end();
  }
}

/** Mirrors the shipped exercise library (data/exercises) into the exercises table, removing entries the files no longer have. */
async function syncExerciseLibrary(db: ReturnType<typeof createDb>["db"]): Promise<void> {
  const library = exerciseLibrary().all;
  const rows = library.map(({ id, source, name, aliases, primaryMuscles, secondaryMuscles, muscleGroup, equipment, category, level, force, mechanic, trackingType, instructions, credit, media }) => ({
    id, source, name, aliases, primaryMuscles, secondaryMuscles, muscleGroup, equipment, category, level, force, mechanic, trackingType, instructions, credit, media,
  }));
  const columns = ["source", "name", "aliases", "primaryMuscles", "secondaryMuscles", "muscleGroup", "equipment", "category", "level", "force", "mechanic", "trackingType", "instructions", "credit", "media"] as const;
  const set = Object.fromEntries(columns.map((column) => [column, sql.raw(`excluded.${exercises[column].name}`)]));
  await db.transaction(async (tx) => {
    for (let i = 0; i < rows.length; i += 500) {
      await tx.insert(exercises).values(rows.slice(i, i + 500)).onConflictDoUpdate({ target: exercises.id, set: { ...set, updatedAt: sql`now()` } });
    }
    if (rows.length) await tx.delete(exercises).where(notInArray(exercises.id, rows.map((row) => row.id)));
  });
}
