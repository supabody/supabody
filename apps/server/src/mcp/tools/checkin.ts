import type { McpServer } from "@modelcontextprotocol/server";
import { and, desc, eq, gt, gte, isNull, lte, sql } from "drizzle-orm";
import { WELLBEING_SCALES } from "@dynadash/shared";
import { z } from "zod";
import { assistantCheckIns, connections, dailyLoad, dataSources, events, workoutDetails } from "../../db/schema/index.js";
import { addDays, localDateInZone } from "../../ingest/time.js";
import { listPlanned, summariseCompliance } from "../../planning/store.js";
import { getDailyMetrics, getScores, getSleep } from "../../read/health.js";
import { getReadiness, getThresholdSuggestions } from "../../read/training.js";
import { type ToolContext, ToolError, defineTool } from "../context.js";

const FIRST_WINDOW_HOURS = 24;
const MAX_WINDOW_DAYS = 30;
const RECOVERY_METRICS = ["resting_heart_rate", "hrv_rmssd", "weight"];
const HOUR = 3_600_000;

const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

/** Plain observations on recent load. Wording stays descriptive: no advice, no health claims. */
function loadNotes(days: Array<{ localDate: string; trainingStress: number; ctl: number; atl: number; tsb: number }>, today: string): string[] {
  const notes: string[] = [];
  const latest = days.at(-1);
  if (!latest) return notes;
  const sumBetween = (from: string, to: string) => days.filter((day) => day.localDate >= from && day.localDate <= to).reduce((sum, day) => sum + day.trainingStress, 0);
  const week = sumBetween(addDays(today, -6), today);
  const earlier = sumBetween(addDays(today, -27), addDays(today, -7)) / 3;
  if (earlier > 50 && week > earlier * 1.5) notes.push(`Training stress in the last 7 days (${Math.round(week)}) is more than 1.5 times the weekly average of the three weeks before (${Math.round(earlier)}).`);
  if (earlier > 50 && week < earlier * 0.5) notes.push(`Training stress in the last 7 days (${Math.round(week)}) is less than half the weekly average of the three weeks before (${Math.round(earlier)}).`);
  if (latest.tsb < -30) notes.push(`Form is ${latest.tsb.toFixed(0)}: fatigue is well above fitness.`);
  const weekAgo = days.find((day) => day.localDate === addDays(latest.localDate, -7));
  if (weekAgo && latest.ctl - weekAgo.ctl > 8) notes.push(`Fitness rose by ${(latest.ctl - weekAgo.ctl).toFixed(1)} in a week, a fast ramp.`);
  const lastActive = days.findLast((day) => day.trainingStress > 0);
  if (lastActive && lastActive.localDate <= addDays(today, -5) && latest.ctl > 10) notes.push(`No scored workout since ${lastActive.localDate}.`);
  return notes;
}

/** Short questions worth asking the user, so readiness and load have what only they can tell. At most three. */
function askUser(unrated: Array<{ id: string; date: string; name: string | null; sport: string; movingTimeS: number | null }>, answeredToday: boolean): string[] {
  const questions = unrated.slice(0, 2).map((workout) => {
    const minutes = workout.movingTimeS ? `${Math.round(workout.movingTimeS / 60)} min ` : "";
    const label = workout.name ?? workout.sport.replaceAll("_", " ");
    return `How hard was the ${minutes}${label} on ${workout.date} (effort 1–10) and how did it feel (1–5)? Save with update_activity, id ${workout.id}.`;
  });
  if (!answeredToday) questions.push("No check-in from the user today: ask briefly about sleep quality, soreness, stress, mood and motivation, and any illness or injury. Save with log_measurement.");
  return questions.slice(0, 3);
}

export function registerCheckInTool(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "check_in",
    title: "Check in",
    description:
      "For scheduled or recurring check-ins: returns what changed since this assistant last called it. Today's readiness (ready, normal, take_it_easy or not_enough_data, with reasons), " +
      "thresholdSuggestions (thresholds a newly arrived workout shows to be out of date; explain and apply with set_athlete_settings only if the user agrees), " +
      "askUser (up to three short questions only the user can answer, such as how hard a recent workout felt; ask at most one or two, never as a questionnaire), " +
      "new workouts (with the planned workout each fulfilled), new nights of sleep, recovery values against their 28-day average, " +
      "planned versus done since last time, today's and tomorrow's planned workouts, how fresh each data source is, and anything unusual in training load. " +
      "Each call moves the marker to now, so the next call starts where this one ended; the first call covers the last 24 hours. Pass peek: true to look without moving the marker, " +
      "or since to read from an earlier moment again (for example the previous result's \"since\" if that reply was lost). Use the result to write the user a short update; say nothing is new when nothing is. " +
      "It covers training, sleep, recovery and the plan, not food: for a recap of eating and drinking call get_nutrition_digest (yesterday, today, the last 7 or 30 days), which keeps no marker.",
    // A read tool on purpose: the marker is the assistant's own bookmark, not the user's data, so a read-only connection can run scheduled check-ins.
    access: "read",
    input: {
      since: z.string().optional().describe("Report changes after this instant (ISO 8601 with offset or Z) instead of the stored marker. At most 30 days back."),
      peek: z.boolean().optional().describe("Do not move the marker. Default false."),
    },
    run: async (input) => {
      const now = new Date();
      const [marker] = await db.select().from(assistantCheckIns).where(and(eq(assistantCheckIns.userId, userId), eq(assistantCheckIns.clientId, ctx.clientId)));
      let since = marker?.lastCheckInAt ?? new Date(now.getTime() - FIRST_WINDOW_HOURS * HOUR);
      if (input.since !== undefined) {
        const given = new Date(input.since);
        if (Number.isNaN(given.getTime()) || !/(Z|[+-]\d{2}:?\d{2})$/.test(input.since.trim())) throw new ToolError(`"${input.since}" is not an instant I can read. Use ISO 8601 with an offset, like 2026-12-02T06:00:00+02:00.`);
        if (given > now) throw new ToolError("\"since\" is in the future. Call get_current_time to check the time.");
        since = given;
      }
      const floor = new Date(now.getTime() - MAX_WINDOW_DAYS * 24 * HOUR);
      const truncated = since < floor;
      if (truncated) since = floor;
      const zone = ctx.profile.timeZone;
      const sinceDate = localDateInZone(since, zone);
      const tomorrow = addDays(ctx.today, 1);

      const [arrived, sleepIds, links, latestWorkouts, latestDaily, loadRows, planned, metrics, scores, readiness, unrated, answeredToday, suggestions] = await Promise.all([
        db
          .select({ event: events, details: workoutDetails, provider: dataSources.provider })
          .from(events)
          .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
          .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
          .where(and(eq(events.userId, userId), eq(events.category, "workout"), isNull(events.deletedAt), isNull(events.duplicateOf), gt(events.createdAt, since)))
          .orderBy(desc(events.startAt))
          .limit(30),
        db.select({ id: events.id }).from(events).where(and(eq(events.userId, userId), eq(events.category, "sleep"), isNull(events.deletedAt), gt(events.updatedAt, since))),
        db.select().from(connections).where(eq(connections.userId, userId)),
        db
          .select({ provider: dataSources.provider, latest: sql<string | null>`max(${events.localDate})::text` })
          .from(events)
          .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
          .where(and(eq(events.userId, userId), eq(events.category, "workout"), isNull(events.deletedAt)))
          .groupBy(dataSources.provider),
        db.execute(sql`select ds.provider, max(da.local_date)::text as latest from daily_aggregates da join data_sources ds on ds.id = da.data_source_id where da.user_id = ${userId}::uuid group by ds.provider`),
        db.select().from(dailyLoad).where(and(eq(dailyLoad.userId, userId), gte(dailyLoad.localDate, addDays(ctx.today, -28)), lte(dailyLoad.localDate, ctx.today))).orderBy(dailyLoad.localDate),
        listPlanned(db, userId, { from: addDays(sinceDate, -1), to: tomorrow }),
        getDailyMetrics(db, userId, RECOVERY_METRICS, addDays(ctx.today, -28), ctx.today),
        getScores(db, userId, sinceDate, ctx.today),
        getReadiness(db, userId, ctx.today, ctx.today),
        db
          .select({ id: events.id, date: events.localDate, name: events.name, sport: workoutDetails.sport, movingTimeS: workoutDetails.movingTimeS })
          .from(events)
          .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
          .where(
            and(
              eq(events.userId, userId),
              eq(events.category, "workout"),
              isNull(events.deletedAt),
              isNull(events.duplicateOf),
              gte(events.localDate, addDays(ctx.today, -1)),
              isNull(workoutDetails.perceivedEffort),
            ),
          )
          .orderBy(desc(events.startAt))
          .limit(3),
        getDailyMetrics(db, userId, Object.keys(WELLBEING_SCALES), ctx.today, ctx.today),
        getThresholdSuggestions(db, userId, ctx.today),
      ]);

      const plannedByEvent = new Map(planned.flatMap((item) => (item.completed ? [[item.completed.activityId, item] as const] : [])));
      const newWorkouts = arrived.map(({ event, details, provider }) => {
        const fulfilled = plannedByEvent.get(event.id);
        return {
          id: event.id,
          date: event.localDate,
          name: event.name,
          sport: details.sport,
          source: provider,
          durationS: Math.round(details.movingTimeS ?? details.elapsedTimeS ?? 0) || null,
          distanceM: details.distanceM === null ? null : Math.round(details.distanceM),
          avgHrBpm: details.avgHrBpm === null ? null : Math.round(details.avgHrBpm),
          trainingStress: details.trainingStress === null ? null : Number(details.trainingStress.toFixed(1)),
          ...(fulfilled ? { planned: { id: fulfilled.id, name: fulfilled.name, compliance: fulfilled.compliance } } : {}),
        };
      });

      const freshNights = new Set(sleepIds.map((row) => row.id));
      const nights = freshNights.size ? (await getSleep(db, userId, addDays(sinceDate, -1), ctx.today)).filter((night) => freshNights.has(night.id)) : [];

      // The newest value of each recovery metric if it is from the window, next to the average of the days before it.
      const recovery = RECOVERY_METRICS.flatMap((code) => {
        const values = metrics[code] ?? [];
        const latest = values.at(-1);
        if (!latest || latest.date < sinceDate) return [];
        const baseline = mean(values.slice(0, -1).map((value) => value.value));
        return [{ metric: code, date: latest.date, value: latest.value, average28d: baseline === null ? null : Number(baseline.toFixed(1)), daysInAverage: values.length - 1, source: latest.source }];
      });

      const due = planned.filter((item) => item.date >= sinceDate && item.date < ctx.today);
      const upcoming = (date: string) => planned.filter((item) => item.date === date).map((item) => ({ id: item.id, name: item.name, sport: item.sport, timeOfDay: item.timeOfDay, status: item.status, planned: item.planned, ...(item.description ? { description: item.description.slice(0, 200) } : {}) }));

      const dailyBy = new Map((latestDaily.rows as Array<{ provider: string; latest: string | null }>).map((row) => [row.provider, row.latest]));
      const workoutBy = new Map(latestWorkouts.map((row) => [row.provider, row.latest]));
      const providers = [...new Set([...links.map((link) => link.provider), ...dailyBy.keys(), ...workoutBy.keys()])].sort();
      const sources = providers.map((provider) => {
        const link = links.find((candidate) => candidate.provider === provider);
        return {
          source: provider,
          ...(link ? { connection: link.status, lastSyncedAt: link.lastSyncedAt?.toISOString() ?? null, hoursSinceSync: link.lastSyncedAt ? Math.round((now.getTime() - link.lastSyncedAt.getTime()) / HOUR) : null } : {}),
          latestWorkoutDate: workoutBy.get(provider) ?? null,
          latestDailyValueDate: dailyBy.get(provider) ?? null,
        };
      });
      const attention = [
        ...links.filter((link) => link.status !== "active").map((link) => `The ${link.provider} connection is not working (${link.status}). The user can reconnect it in Dynadash under Settings → Data sources.`),
        ...links.filter((link) => link.status === "active" && link.lastSyncedAt && now.getTime() - link.lastSyncedAt.getTime() > 48 * HOUR).map((link) => `${link.provider} has not synced for more than two days.`),
      ];

      const latestLoad = loadRows.at(-1);
      if (!input.peek) {
        // Never backwards: reading an earlier window again with `since` keeps the newer marker.
        await db
          .insert(assistantCheckIns)
          .values({ userId, clientId: ctx.clientId, lastCheckInAt: now })
          .onConflictDoUpdate({ target: [assistantCheckIns.userId, assistantCheckIns.clientId], set: { lastCheckInAt: now, updatedAt: now } });
      }
      const nothingNew = newWorkouts.length === 0 && nights.length === 0 && recovery.length === 0 && due.length === 0;
      return {
        today: ctx.today,
        checkedInAt: now.toISOString(),
        since: since.toISOString(),
        previousCheckInAt: marker?.lastCheckInAt.toISOString() ?? null,
        ...(marker || input.since !== undefined ? {} : { firstCheckIn: true }),
        ...(truncated ? { note: `The window was shortened to the last ${MAX_WINDOW_DAYS} days. Use list_activities and get_plan_compliance for older changes.` } : {}),
        markerMoved: !input.peek,
        nothingNew,
        readiness: readiness[0] ? { status: readiness[0].status, reasons: readiness[0].reasons } : null,
        // Brought up once, when the workout behind it arrives; get_athlete_settings always lists them.
        thresholdSuggestions: suggestions.filter((suggestion) => arrived.some(({ event }) => event.id === suggestion.basedOn.activityId)),
        askUser: askUser(unrated, Object.values(answeredToday).some((values) => values.length > 0)),
        newWorkouts,
        newSleep: nights.map(({ id: _id, startAt: _start, endAt: _end, utcOffsetSeconds: _offset, ...night }) => night),
        recovery,
        scores: scores.filter((score) => score.kind !== "sleep"),
        plannedVsDone: { summary: summariseCompliance(due), workouts: due.map((item) => ({ id: item.id, date: item.date, name: item.name, status: item.status, planned: item.planned, completed: item.completed, compliance: item.compliance })) },
        plannedToday: upcoming(ctx.today),
        plannedTomorrow: upcoming(tomorrow),
        trainingLoad: latestLoad ? { date: latestLoad.localDate, fitness: Number(latestLoad.ctl.toFixed(1)), fatigue: Number(latestLoad.atl.toFixed(1)), form: Number(latestLoad.tsb.toFixed(1)), notes: loadNotes(loadRows, ctx.today) } : null,
        dataFreshness: { sources, attention },
      };
    },
  });
}
