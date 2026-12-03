import { and, desc, eq, gte, isNull, lt, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { dailyLoad, events, goals, workoutDetails } from "../db/schema/index.js";
import { addDays } from "../ingest/time.js";
import { projectLoadSeries } from "../metrics/load.js";
import { readAvailability } from "./availability.js";
import { goalView, listPlanned } from "./store.js";

/** Fitness (CTL) and fatigue (ATL) at the end of the day before `date`. */
export async function loadAtStartOf(db: Db, userId: string, date: string): Promise<{ ctl: number; atl: number }> {
  const [last] = await db.select().from(dailyLoad).where(and(eq(dailyLoad.userId, userId), lt(dailyLoad.localDate, date))).orderBy(desc(dailyLoad.localDate)).limit(1);
  // The stored series may end some days back when nothing new arrived; those days were rest.
  const start = { ctl: last?.ctl ?? 0, atl: last?.atl ?? 0 };
  if (!last || addDays(last.localDate, 1) >= date) return start;
  const gap = projectLoadSeries(start, new Map(), addDays(last.localDate, 1), addDays(date, -1)).at(-1)!;
  return { ctl: gap.ctl, atl: gap.atl };
}

/**
 * Training load from today to `to` if the plan is followed. Starts from the
 * fitness and fatigue at the end of yesterday. Today counts what is already done
 * plus what is still planned; later days count planned workouts only.
 */
export async function getProjectedLoad(db: Db, userId: string, today: string, to: string) {
  const start = await loadAtStartOf(db, userId, today);
  const [done] = await db
    .select({ stress: sql<number>`coalesce(sum(${workoutDetails.trainingStress}), 0)::float8` })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .where(and(eq(events.userId, userId), eq(events.category, "workout"), isNull(events.deletedAt), isNull(events.duplicateOf), eq(events.localDate, today)));
  const completedToday = done?.stress ?? 0;

  const open = (await listPlanned(db, userId, { from: today, to })).filter((item) => item.status === "planned");
  const planned = new Map<string, { stress: number; workouts: number; unscored: number }>();
  for (const item of open) {
    const day = planned.get(item.date) ?? { stress: 0, workouts: 0, unscored: 0 };
    day.workouts++;
    if (item.planned.load === null) day.unscored++;
    else day.stress += item.planned.load;
    planned.set(item.date, day);
  }
  const stress = new Map([...planned].map(([date, day]) => [date, day.stress]));
  stress.set(today, (stress.get(today) ?? 0) + completedToday);
  const series = projectLoadSeries(start, stress, today, to);
  const round = (value: number) => Number(value.toFixed(1));
  return {
    from: today,
    to,
    startingFrom: { fitness: round(start.ctl), fatigue: round(start.atl), form: round(start.ctl - start.atl) },
    completedTodayStress: round(completedToday),
    unscoredWorkouts: open.filter((item) => item.planned.load === null).length,
    days: series.map((day) => {
      const plan = planned.get(day.localDate);
      return {
        date: day.localDate,
        // Null when the day's planned workouts all lack a training stress: unknown, not a rest day. A day with nothing planned is zero.
        plannedStress: plan && plan.unscored === plan.workouts ? null : round(plan?.stress ?? 0),
        plannedWorkouts: plan?.workouts ?? 0,
        ...(plan?.unscored ? { unscoredWorkouts: plan.unscored } : {}),
        fitness: round(day.ctl),
        fatigue: round(day.atl),
        form: round(day.tsb),
      };
    }),
  };
}

/** For get_overview: upcoming goals, today's planned workouts and the user's usual training week, each only when there is something to say. */
export async function planningOverview(db: Db, userId: string, today: string) {
  const upcoming = await db
    .select()
    .from(goals)
    .where(and(eq(goals.userId, userId), eq(goals.status, "active"), gte(goals.eventDate, today), lte(goals.eventDate, addDays(today, 366))))
    .orderBy(goals.eventDate)
    .limit(5);
  const todays = await listPlanned(db, userId, { from: today, to: today });
  const availability = await readAvailability(db, userId);
  return {
    ...(upcoming.length ? { upcomingGoals: upcoming.map((goal) => goalView(goal, today)).map(({ id, name, date, daysAway, sport, priority }) => ({ id, name, date, daysAway, sport, priority })) } : {}),
    ...(todays.length ? { plannedToday: todays.map((item) => ({ id: item.id, name: item.name, sport: item.sport, timeOfDay: item.timeOfDay, status: item.status, planned: item.planned })) } : {}),
    ...(availability ? { availability: { days: availability.days, longSessionDay: availability.longSessionDay, weeklyHours: availability.weeklyHours, notes: availability.notes } } : {}),
  };
}
