import { asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { lifterMaxes, programEnrollments, strengthExercises, strengthSessions, strengthSets, workoutCurves } from "../db/schema/index.js";

/** Export sections for the training tables: strength exercises with their sets, and the best efforts computed per workout. */
export async function trainingExport(db: Db, userId: string): Promise<Record<string, unknown>> {
  const exercises = await db.select().from(strengthExercises).where(eq(strengthExercises.userId, userId)).orderBy(asc(strengthExercises.eventId), asc(strengthExercises.index));
  const sets = await db.select().from(strengthSets).where(eq(strengthSets.userId, userId)).orderBy(asc(strengthSets.index));
  const setsByExercise = new Map<string, typeof sets>();
  for (const set of sets) setsByExercise.set(set.exerciseId, [...(setsByExercise.get(set.exerciseId) ?? []), set]);
  const curves = await db.select().from(workoutCurves).where(eq(workoutCurves.userId, userId));
  const sessions = await db.select().from(strengthSessions).where(eq(strengthSessions.userId, userId)).orderBy(asc(strengthSessions.startedAt));
  const maxes = await db.select().from(lifterMaxes).where(eq(lifterMaxes.userId, userId)).orderBy(asc(lifterMaxes.exerciseId), asc(lifterMaxes.effectiveFrom));
  const programs = await db.select().from(programEnrollments).where(eq(programEnrollments.userId, userId)).orderBy(asc(programEnrollments.createdAt));
  return {
    strengthExercises: exercises.map(({ userId: _owner, ...exercise }) => ({
      ...exercise,
      sets: (setsByExercise.get(exercise.id) ?? []).map(({ userId: _setOwner, exerciseId: _exercise, ...set }) => set),
    })),
    workoutBestEfforts: curves.map(({ userId: _owner, ...row }) => row),
    strengthSessions: sessions.map(({ userId: _owner, ...row }) => row),
    lifterMaxes: maxes.map(({ userId: _owner, ...row }) => row),
    programEnrollments: programs.map(({ userId: _owner, ...row }) => row),
  };
}
