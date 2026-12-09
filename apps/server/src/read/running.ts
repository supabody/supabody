import { and, asc, eq, gte, isNull, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { events, trainingProfiles, workoutDetails } from "../db/schema/index.js";
import { addDays } from "../ingest/time.js";
import { REPORTED, type RunEffort } from "../metrics/race.js";
import type { Run } from "../metrics/running-base.js";
import { getBestEfforts } from "./training.js";

/** Completed runs between two local dates: the user's own, not deleted, one copy per workout. */
export async function listRuns(db: Db, userId: string, from: string, to: string): Promise<Run[]> {
  const rows = await db
    .select({ id: events.id, date: events.localDate, distanceM: workoutDetails.distanceM, movingS: workoutDetails.movingTimeS, elapsedS: workoutDetails.elapsedTimeS })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .where(
      and(
        eq(events.userId, userId),
        eq(events.category, "workout"),
        isNull(events.deletedAt),
        isNull(events.duplicateOf),
        eq(workoutDetails.sport, "running"),
        gte(events.localDate, from),
        lte(events.localDate, to),
      ),
    )
    .orderBy(asc(events.startAt));
  return rows.map((row) => ({ activityId: row.id, date: row.date, distanceM: row.distanceM, durationS: row.movingS ?? row.elapsedS }));
}

/**
 * The efforts race estimates start from: the fastest stretches of the last 90
 * days, plus the current race time the user reported in their training profile.
 */
export async function raceEfforts(db: Db, userId: string, today: string): Promise<{ bests: RunEffort[]; efforts: RunEffort[]; profile: typeof trainingProfiles.$inferSelect | null }> {
  const bests = (await getBestEfforts(db, userId, { from: addDays(today, -89), to: today, sport: "running" }))[0]?.pace ?? [];
  const [profile] = await db.select().from(trainingProfiles).where(eq(trainingProfiles.userId, userId));
  const reported = profile?.profile.currentRace;
  const efforts = [...bests, ...(reported ? [{ distanceM: reported.distanceM, timeS: reported.timeS, activityId: REPORTED, date: reported.date ?? today }] : [])];
  return { bests, efforts, profile: profile ?? null };
}
