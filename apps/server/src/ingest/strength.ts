import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { events, strengthExercises, strengthSets } from "../db/schema/index.js";
import type { CanonicalStrengthExercise } from "./canonical.js";

/**
 * Replaces the exercises and sets of one workout. Part of the writer
 * (src/ingest/writer.ts calls it inside its transaction); nothing else writes
 * these tables.
 */
export async function replaceStrength(db: Db, userId: string, eventId: string, exercises: CanonicalStrengthExercise[]): Promise<void> {
  // The workout must be this user's: nothing is removed from or added to anyone else's.
  const [owned] = await db.select({ id: events.id }).from(events).where(and(eq(events.id, eventId), eq(events.userId, userId)));
  if (!owned) return;
  await db.delete(strengthExercises).where(and(eq(strengthExercises.eventId, eventId), eq(strengthExercises.userId, userId)));
  for (const [index, exercise] of exercises.entries()) {
    const [row] = await db
      .insert(strengthExercises)
      .values({
        userId,
        eventId,
        index,
        name: exercise.name,
        canonicalExerciseId: exercise.canonicalExerciseId ?? null,
        supersetGroup: exercise.supersetGroup ?? null,
        notes: exercise.notes ?? null,
      })
      .returning({ id: strengthExercises.id });
    if (exercise.sets.length === 0) continue;
    await db.insert(strengthSets).values(
      exercise.sets.map((set, setIndex) => ({
        exerciseId: row!.id,
        userId,
        index: setIndex,
        setType: set.setType ?? "normal",
        loadType: set.loadType ?? "external",
        reps: set.reps ?? null,
        weightKg: set.weightKg ?? null,
        rir: set.rir ?? null,
        rpe: set.rpe ?? null,
        durationS: set.durationS ?? null,
        distanceM: set.distanceM ?? null,
      })),
    );
  }
}

export interface StoredStrengthSet {
  setType: "warm_up" | "normal" | "drop" | "failure";
  loadType: "external" | "bodyweight" | "weighted_bodyweight" | "assisted";
  reps: number | null;
  weightKg: number | null;
  rir: number | null;
  rpe: number | null;
  durationS: number | null;
  /** Only present for distance sets. */
  distanceM?: number;
}
export interface StoredStrengthExercise {
  name: string;
  canonicalExerciseId: string | null;
  supersetGroup: string | null;
  notes: string | null;
  sets: StoredStrengthSet[];
}

/** The exercises and sets of one workout in the order performed; empty when it has none. */
export async function readStrength(db: Db, eventId: string): Promise<StoredStrengthExercise[]> {
  const exercises = await db.select().from(strengthExercises).where(eq(strengthExercises.eventId, eventId)).orderBy(asc(strengthExercises.index));
  if (exercises.length === 0) return [];
  const sets = await db
    .select()
    .from(strengthSets)
    .where(inArray(strengthSets.exerciseId, exercises.map((exercise) => exercise.id)))
    .orderBy(asc(strengthSets.index));
  return exercises.map((exercise) => ({
    name: exercise.name,
    canonicalExerciseId: exercise.canonicalExerciseId,
    supersetGroup: exercise.supersetGroup,
    notes: exercise.notes,
    sets: sets
      .filter((set) => set.exerciseId === exercise.id)
      .map((set) => ({ setType: set.setType, loadType: set.loadType, reps: set.reps, weightKg: set.weightKg, rir: set.rir, rpe: set.rpe, durationS: set.durationS, ...(set.distanceM !== null ? { distanceM: set.distanceM } : {}) })),
  }));
}

/**
 * Sets the exercises of a stored workout on the user's behalf (the assistant's
 * edit path). `editedFields` says whether later syncs from the device may
 * replace them: it holds "strength" after an edit.
 */
export async function setWorkoutStrength(db: Db, userId: string, eventId: string, exercises: CanonicalStrengthExercise[], editedFields: string[]): Promise<void> {
  await db.transaction(async (tx) => {
    await replaceStrength(tx as unknown as Db, userId, eventId, exercises);
    await tx.update(events).set({ editedFields, updatedAt: new Date() }).where(and(eq(events.id, eventId), eq(events.userId, userId)));
  });
}
