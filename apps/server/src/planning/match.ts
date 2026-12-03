import { type SQL, and, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { readProfile } from "../api/profile.js";
import type { Db } from "../db/client.js";
import { events, plannedWorkouts, workoutDetails, workoutTemplates } from "../db/schema/index.js";
import { addDays, localDateInZone, zoneOffsetSeconds } from "../ingest/time.js";

/**
 * Completed-versus-planned matching.
 *
 * The rule, applied afresh to every affected day so the result never depends on
 * the order in which things arrived:
 *  1. A match the assistant set by hand stays while its workout exists.
 *  2. Same day, same sport family. With several candidates (two-a-days) the
 *     pairs closest in start time are taken first when the plan gives a time of
 *     day, otherwise the pairs closest in duration.
 *  3. Once its day has passed, a planned workout still unmatched may take a
 *     same-sport workout from the day before or after (a moved day), if no
 *     planned workout of that day claimed it and its length is between half and
 *     double the planned one. Waiting for the day to pass keeps an unplanned
 *     workout from being counted for a session the athlete may still do.
 * Skipped planned workouts are never matched. Only the best copy of a workout
 * recorded by several sources is considered; deleted workouts never are.
 * An unmatched planned workout is "planned" until its day has passed, then "missed".
 */

/** Sports that count as the same for matching. */
const FAMILY: Record<string, string> = { e_biking: "cycling", hiking: "walking", fitness_equipment: "training", hiit: "training" };
export const sportFamily = (sport: string) => FAMILY[sport] ?? sport;

export interface MatchPlanned {
  id: string;
  date: string;
  sport: string;
  timeOfDay: string | null;
  durationS: number | null;
  status: "planned" | "completed" | "skipped" | "missed";
  /** A workout the assistant linked by hand, if any. */
  manualEventId: string | null;
}
export interface MatchWorkout {
  id: string;
  date: string;
  sport: string;
  /** Local start as minutes after midnight. */
  startMinute: number;
  durationS: number | null;
}

const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
const minuteOf = (timeOfDay: string) => Number(timeOfDay.slice(0, 2)) * 60 + Number(timeOfDay.slice(3, 5));

function cost(planned: MatchPlanned, workout: MatchWorkout): number {
  if (planned.timeOfDay) return Math.abs(minuteOf(planned.timeOfDay) - workout.startMinute) / 60;
  if (planned.durationS && workout.durationS) return Math.abs(Math.log(workout.durationS / planned.durationS));
  return 0;
}

/**
 * Pure matching over a set of planned and completed workouts. `taken` lists
 * workouts already claimed by planned workouts outside the set. Returns the
 * workout id for every planned workout that has a match.
 */
export function matchWorkouts(planned: MatchPlanned[], workouts: MatchWorkout[], today: string, taken: ReadonlySet<string> = new Set()): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set(taken);
  const byId = new Map(workouts.map((workout) => [workout.id, workout]));
  const open = planned.filter((item) => item.status !== "skipped");

  for (const item of open) {
    if (item.manualEventId && byId.has(item.manualEventId) && !used.has(item.manualEventId)) {
      result.set(item.id, item.manualEventId);
      used.add(item.manualEventId);
    }
  }

  const sameDay: Array<{ planned: MatchPlanned; workout: MatchWorkout; cost: number; order: number }> = [];
  open.forEach((item, order) => {
    if (result.has(item.id)) return;
    for (const workout of workouts) {
      if (workout.date === item.date && sportFamily(workout.sport) === sportFamily(item.sport)) sameDay.push({ planned: item, workout, cost: cost(item, workout), order });
    }
  });
  sameDay.sort((a, b) => a.cost - b.cost || a.order - b.order || a.workout.startMinute - b.workout.startMinute);
  for (const pair of sameDay) {
    if (result.has(pair.planned.id) || used.has(pair.workout.id)) continue;
    result.set(pair.planned.id, pair.workout.id);
    used.add(pair.workout.id);
  }

  for (const item of [...open].sort((a, b) => a.date.localeCompare(b.date))) {
    if (result.has(item.id) || item.date >= today) continue;
    const candidates = workouts
      .filter((workout) => {
        if (used.has(workout.id) || sportFamily(workout.sport) !== sportFamily(item.sport)) return false;
        if (Math.abs(dayNumber(workout.date) - dayNumber(item.date)) !== 1) return false;
        if (!item.durationS || !workout.durationS) return true;
        const ratio = workout.durationS / item.durationS;
        return ratio >= 0.5 && ratio <= 2;
      })
      .sort((a, b) => cost(item, a) - cost(item, b) || a.date.localeCompare(b.date));
    const pick = candidates[0];
    if (pick) {
      result.set(item.id, pick.id);
      used.add(pick.id);
    }
  }
  return result;
}

const usable = and(isNull(events.deletedAt), isNull(events.duplicateOf));

/**
 * Re-decides matches and statuses around the given workouts and dates, and
 * around any planned workout whose matched workout was deleted or replaced by
 * another source's copy. Safe to call at any time and as often as needed.
 */
export async function rematchPlanned(db: Db, userId: string, around: { eventIds?: string[]; dates?: string[] } = {}): Promise<void> {
  const dates = new Set(around.dates ?? []);
  const eventIds = around.eventIds ?? [];
  if (eventIds.length) {
    for (const row of await db.select({ date: events.localDate }).from(events).where(and(eq(events.userId, userId), inArray(events.id, eventIds)))) dates.add(row.date);
    for (const row of await db.select({ date: plannedWorkouts.scheduledDate }).from(plannedWorkouts).where(and(eq(plannedWorkouts.userId, userId), inArray(plannedWorkouts.completedEventId, eventIds)))) dates.add(row.date);
  }
  const stale = await db
    .select({ date: plannedWorkouts.scheduledDate })
    .from(plannedWorkouts)
    .leftJoin(events, eq(events.id, plannedWorkouts.completedEventId))
    .where(
      and(
        eq(plannedWorkouts.userId, userId),
        or(
          and(isNotNull(plannedWorkouts.completedEventId), or(isNotNull(events.deletedAt), isNotNull(events.duplicateOf))),
          and(eq(plannedWorkouts.status, "completed"), isNull(plannedWorkouts.completedEventId)),
        ),
      ),
    );
  for (const row of stale) dates.add(row.date);
  if (dates.size === 0) return;

  const sorted = [...dates].sort();
  const from = addDays(sorted[0]!, -1);
  const to = addDays(sorted.at(-1)!, 1);
  const profile = await readProfile(db, userId);
  const today = localDateInZone(new Date(), profile.timeZone);

  const plannedRows = await db
    .select({ planned: plannedWorkouts, templateDuration: workoutTemplates.estimatedDurationS })
    .from(plannedWorkouts)
    .leftJoin(workoutTemplates, eq(workoutTemplates.id, plannedWorkouts.templateId))
    .where(and(eq(plannedWorkouts.userId, userId), gte(plannedWorkouts.scheduledDate, from), lte(plannedWorkouts.scheduledDate, to)))
    .orderBy(plannedWorkouts.scheduledDate, sql`${plannedWorkouts.timeOfDay} asc nulls last`, plannedWorkouts.createdAt);
  if (plannedRows.length === 0) return;

  const loadWorkouts = async (where: SQL | undefined): Promise<MatchWorkout[]> => {
    const rows = await db
      .select({ event: events, sport: workoutDetails.sport, movingTimeS: workoutDetails.movingTimeS, elapsedTimeS: workoutDetails.elapsedTimeS })
      .from(events)
      .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
      .where(and(eq(events.userId, userId), eq(events.category, "workout"), usable, where))
      .orderBy(events.startAt);
    return rows.map(({ event, sport, movingTimeS, elapsedTimeS }) => {
      const offset = event.utcOffsetSeconds ?? zoneOffsetSeconds(event.startAt, event.timeZone ?? profile.timeZone);
      const local = new Date(event.startAt.getTime() + offset * 1000);
      return { id: event.id, date: event.localDate, sport, startMinute: local.getUTCHours() * 60 + local.getUTCMinutes(), durationS: movingTimeS ?? elapsedTimeS };
    });
  };
  const workouts = await loadWorkouts(and(gte(events.localDate, addDays(from, -1)), lte(events.localDate, addDays(to, 1))));

  // A workout linked by hand counts however far from the planned day it is. A link to a copy
  // that another source's copy now hides moves to the copy that is shown.
  const manualTarget = new Map<string, string>();
  const linkedIds = [...new Set(plannedRows.flatMap(({ planned }) => (planned.matchMethod === "manual" && planned.completedEventId ? [planned.completedEventId] : [])))];
  if (linkedIds.length) {
    const linked = await db
      .select({ id: events.id, duplicateOf: events.duplicateOf })
      .from(events)
      .where(and(eq(events.userId, userId), eq(events.category, "workout"), isNull(events.deletedAt), inArray(events.id, linkedIds)));
    for (const row of linked) manualTarget.set(row.id, row.duplicateOf ?? row.id);
    const outside = [...new Set(manualTarget.values())].filter((id) => !workouts.some((workout) => workout.id === id));
    if (outside.length) workouts.push(...(await loadWorkouts(inArray(events.id, outside))));
  }
  const manualOf = (planned: (typeof plannedRows)[number]["planned"]) => (planned.matchMethod === "manual" && planned.completedEventId ? (manualTarget.get(planned.completedEventId) ?? null) : null);

  // Workouts claimed by planned workouts outside the window stay theirs.
  const inWindow = new Set(plannedRows.map((row) => row.planned.id));
  const claimed = workouts.length
    ? await db.select({ id: plannedWorkouts.id, eventId: plannedWorkouts.completedEventId }).from(plannedWorkouts).where(and(eq(plannedWorkouts.userId, userId), inArray(plannedWorkouts.completedEventId, workouts.map((workout) => workout.id))))
    : [];
  const taken = new Set(claimed.filter((row) => !inWindow.has(row.id)).map((row) => row.eventId!));

  const matches = matchWorkouts(
    plannedRows.map(({ planned, templateDuration }) => ({
      id: planned.id,
      date: planned.scheduledDate,
      sport: planned.sport,
      timeOfDay: planned.timeOfDay,
      durationS: planned.plannedDurationS ?? templateDuration,
      status: planned.status,
      manualEventId: manualOf(planned),
    })),
    workouts,
    today,
    taken,
  );

  for (const { planned } of plannedRows) {
    if (planned.status === "skipped") continue;
    const eventId = matches.get(planned.id) ?? null;
    const status = eventId ? "completed" : planned.scheduledDate < today ? "missed" : "planned";
    const matchMethod = eventId ? (manualOf(planned) === eventId ? "manual" : "auto") : null;
    if (eventId === planned.completedEventId && status === planned.status && matchMethod === planned.matchMethod) continue;
    await db.update(plannedWorkouts).set({ completedEventId: eventId, status, matchMethod, updatedAt: new Date() }).where(eq(plannedWorkouts.id, planned.id));
  }
}

/** Job: settles planned workouts whose day has passed in the user's time zone: matched to a moved workout, or "missed". Returns how many days were settled. */
export async function markMissedPlanned(db: Db, settle: typeof rematchPlanned = rematchPlanned): Promise<number> {
  const result = await db.execute(sql`
    select distinct pw.user_id, pw.scheduled_date::text as date
    from planned_workouts pw left join profiles p on p.user_id = pw.user_id
    where pw.status = 'planned' and pw.scheduled_date < (now() at time zone coalesce(p.time_zone, 'UTC'))::date`);
  const byUser = new Map<string, string[]>();
  for (const row of result.rows as Array<{ user_id: string; date: string }>) byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row.date]);
  // One user's failure must not keep the others waiting; it is reported once everyone was tried.
  const failures: unknown[] = [];
  for (const [userId, dates] of byUser) await settle(db, userId, { dates }).catch((error: unknown) => failures.push(error));
  if (failures.length) throw new AggregateError(failures, `Settling planned workouts failed for ${failures.length} of ${byUser.size} users`);
  return result.rows.length;
}
