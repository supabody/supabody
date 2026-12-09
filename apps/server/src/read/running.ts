import { and, asc, eq, gte, isNull, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { events, workoutDetails } from "../db/schema/index.js";
import type { Run } from "../metrics/running-base.js";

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
