import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { workoutCurves, workoutStreams } from "../db/schema/index.js";
import { computeCurves } from "../metrics/curves.js";
import { type StreamChannel, type Streams, decodeChannel } from "./streams.js";

/** Raise when the computation in src/metrics/curves.ts changes; stored rows of an older version are recomputed by the backfill. */
export const CURVE_VERSION = 2;

const CURVE_CHANNELS: StreamChannel[] = ["elapsed_s", "power", "distance", "speed", "heart_rate"];

/** Computes and stores the best efforts of one workout from its streams. Part of the writer; called inside its transaction. */
export async function storeWorkoutCurves(db: Db, userId: string, eventId: string, sport: string, streams: Streams): Promise<void> {
  // Without streams an empty row is stored: "looked at, nothing to report".
  let curves: ReturnType<typeof computeCurves> = { powerW: {}, paceS: {}, hrBpm: {} };
  try {
    if (streams.elapsed_s?.length) curves = computeCurves(streams, sport);
  } catch (error) {
    // Best efforts are an extra: a recording they cannot be computed for is still stored, without them.
    console.error(`[curves] best efforts could not be computed for workout ${eventId}`, error);
  }
  const values = { version: CURVE_VERSION, powerW: curves.powerW, paceS: curves.paceS, hrBpm: curves.hrBpm, computedAt: new Date() };
  await db
    .insert(workoutCurves)
    .values({ eventId, userId, ...values })
    .onConflictDoUpdate({ target: workoutCurves.eventId, set: values });
}

/**
 * Computes best efforts for stored workouts that have streams but no current
 * curve row: workouts imported before this feature existed, or computed by an
 * older version. Safe to run at any time and from several processes at once.
 * Returns the number of workouts processed.
 */
export async function backfillWorkoutCurves(db: Db, options: { userId?: string; batchSize?: number } = {}): Promise<number> {
  const batchSize = options.batchSize ?? 50;
  let done = 0;
  for (;;) {
    const pending = await db.execute(sql`
      select e.id, e.user_id, d.sport
      from events e
      join workout_details d on d.event_id = e.id
      where e.category = 'workout'
        ${options.userId ? sql`and e.user_id = ${options.userId}::uuid` : sql``}
        and exists (select 1 from workout_streams s where s.event_id = e.id and s.channel = 'elapsed_s')
        and not exists (select 1 from workout_curves c where c.event_id = e.id and c.version = ${CURVE_VERSION})
      order by e.start_at desc
      limit ${batchSize}`);
    const rows = pending.rows as Array<{ id: string; user_id: string; sport: string }>;
    if (rows.length === 0) return done;
    for (const row of rows) {
      const stored = await db
        .select()
        .from(workoutStreams)
        .where(and(eq(workoutStreams.eventId, row.id), inArray(workoutStreams.channel, CURVE_CHANNELS)));
      let streams: Streams = {};
      try {
        for (const channel of stored) streams[channel.channel as StreamChannel] = decodeChannel(channel.data);
      } catch (error) {
        // An unreadable stream gets an empty row, so this workout is not picked up again on every start.
        console.error(`[curves] streams of workout ${row.id} could not be read`, error);
        streams = {};
      }
      await storeWorkoutCurves(db, row.user_id, row.id, row.sport, streams);
      done++;
    }
  }
}

/** The stored best efforts of one workout, or null when it has none. */
export async function readWorkoutCurves(db: Db, eventId: string): Promise<{ powerW: Record<string, number>; paceS: Record<string, number> } | null> {
  const [row] = await db.select({ powerW: workoutCurves.powerW, paceS: workoutCurves.paceS }).from(workoutCurves).where(eq(workoutCurves.eventId, eventId));
  if (!row || (Object.keys(row.powerW).length === 0 && Object.keys(row.paceS).length === 0)) return null;
  return row;
}
