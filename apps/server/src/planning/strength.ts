import { type StrengthPrescription, strengthToBlocks, trackingTypeOf } from "@supabody/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { workoutTemplates } from "../db/schema/index.js";
import { findLibraryExercise, searchLibrary } from "../exercises/library.js";
import { snakeCase } from "../read/exercises.js";
import { writeBlocks } from "./store.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Ties each prescribed exercise to the library: a known id is written as the library spells it and
 * fills in the tracking type and muscle group; otherwise an exact name match gives one. An
 * exercise the library does not have keeps a snake_case id of its own, so the next session finds it.
 */
export function resolvePrescription(exercises: StrengthPrescription): StrengthPrescription {
  return exercises.map((exercise) => {
    const byId = exercise.exerciseId ? (findLibraryExercise(exercise.exerciseId) ?? findLibraryExercise(exercise.exerciseId.trim().replace(/\s+/g, "_"))) : undefined;
    // An id the library does not know may still be a library exercise under its plain name.
    const [top] = byId ? [] : searchLibrary(exercise.name, 1);
    const library = byId ?? (top?.score === 1 ? top.exercise : undefined);
    const supersetGroup = exercise.supersetGroup?.toUpperCase();
    return {
      ...exercise,
      exerciseId: library?.id ?? snakeCase(exercise.exerciseId ?? exercise.name),
      ...(supersetGroup ? { supersetGroup } : {}),
      trackingType: exercise.trackingType ?? library?.trackingType ?? trackingTypeOf(exercise),
      ...(library ? { muscleGroup: library.muscleGroup, ...(library.equipment ? { equipment: library.equipment } : {}) } : {}),
    };
  });
}

/** Saves a prescription on a template, with the same workout as blocks and steps. */
export async function writeStrength(tx: Db | Tx, templateId: string, exercises: StrengthPrescription): Promise<void> {
  await tx.update(workoutTemplates).set({ strength: exercises, updatedAt: new Date() }).where(eq(workoutTemplates.id, templateId));
  await writeBlocks(tx, templateId, strengthToBlocks(exercises));
}
