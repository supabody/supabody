import { asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { assistantCheckIns, goals, plannedWorkoutPushes, plannedWorkouts, trainingAvailability, trainingPlans, trainingProfiles, workoutPushSettings, workoutTemplates } from "../db/schema/index.js";
import { readBlocks } from "./store.js";

/** Every planning table for the account export, as sections keyed by name. Templates carry their blocks and steps. */
export async function exportPlanning(db: Db, userId: string): Promise<Record<string, unknown[]>> {
  const strip = <T extends { userId: string }>(rows: T[]) => rows.map(({ userId: _owner, ...row }) => row);
  const templates = await db.select().from(workoutTemplates).where(eq(workoutTemplates.userId, userId)).orderBy(asc(workoutTemplates.createdAt));
  const blocks = await readBlocks(db, templates.map((template) => template.id));
  return {
    goals: strip(await db.select().from(goals).where(eq(goals.userId, userId)).orderBy(asc(goals.createdAt))),
    trainingPlans: strip(await db.select().from(trainingPlans).where(eq(trainingPlans.userId, userId)).orderBy(asc(trainingPlans.startDate))),
    workoutTemplates: strip(templates).map((template) => ({ ...template, blocks: blocks.get(template.id) ?? [] })),
    plannedWorkouts: strip(await db.select().from(plannedWorkouts).where(eq(plannedWorkouts.userId, userId)).orderBy(asc(plannedWorkouts.scheduledDate))),
    plannedWorkoutPushes: strip(await db.select().from(plannedWorkoutPushes).where(eq(plannedWorkoutPushes.userId, userId))),
    workoutPushSettings: strip(await db.select().from(workoutPushSettings).where(eq(workoutPushSettings.userId, userId))),
    trainingAvailability: strip(await db.select().from(trainingAvailability).where(eq(trainingAvailability.userId, userId))),
    trainingProfile: strip(await db.select().from(trainingProfiles).where(eq(trainingProfiles.userId, userId))),
    assistantCheckIns: strip(await db.select().from(assistantCheckIns).where(eq(assistantCheckIns.userId, userId))),
  };
}
