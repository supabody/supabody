import { listMaxes, stepOf } from "../../strength/maxes.js";
import { CLINICAL_METRIC_CODES, METRIC_TYPES, SPORTS, metricByCode } from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getAthleteSettings } from "../../athlete.js";
import { auditLog, connections, dataSources, notes, samples } from "../../db/schema/index.js";
import { STREAM_CHANNELS } from "../../ingest/streams.js";
import { addDays, localDateInZone, zoneOffsetSeconds } from "../../ingest/time.js";
import { countBySport, getActivity, getActivityStreams, listActivities } from "../../read/activities.js";
import { getReadiness, getThresholdSuggestions } from "../../read/training.js";
import { getDailyMetrics, getScores, getSleep, getTrainingLoad, trainingRamp, latestTrainingLoad } from "../../read/health.js";
import { nutritionOverview } from "../../read/nutrition.js";
import { type ToolContext, ToolError, dateRange, defineTool } from "../context.js";
import { unitPreferences } from "./body.js";
import { planningOverview } from "../../planning/projection.js";

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const fromDate = localDate.optional().describe("First local date to include (YYYY-MM-DD).");
const toDate = localDate.optional().describe("Last local date to include (YYYY-MM-DD). Defaults to today in the user's time zone.");
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Not a valid id");

function ageOn(birthDate: string | null, today: string): number | null {
  if (!birthDate) return null;
  const years = Number(today.slice(0, 4)) - Number(birthDate.slice(0, 4));
  return today.slice(5) < birthDate.slice(5) ? years - 1 : years;
}

export function registerReadTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "get_overview",
    title: "Get overview",
    description:
      "Start here. Returns who the user is (age, sex, time zone, preferred units), today's date for them, which data sources are connected and how fresh their data is, " +
      "which data categories they allow Supabody to store, their current thresholds, current training load, today's readiness (see get_readiness), and a summary of the last 7 days. " +
      "Call this once at the start of a conversation before other tools.",
    access: "read",
    input: {},
    run: async () => {
      const weekStart = addDays(ctx.today, -6);
      const [settings, load, week, recent, sources, links, freshness, readiness] = await Promise.all([
        getAthleteSettings(db, userId, ctx.today),
        latestTrainingLoad(db, userId),
        countBySport(db, userId, weekStart, ctx.today),
        listActivities(db, userId, { limit: 1 }),
        db.select({ provider: dataSources.provider, device: dataSources.deviceModel }).from(dataSources).where(eq(dataSources.userId, userId)),
        db.select({ provider: connections.provider, status: connections.status, lastSyncedAt: connections.lastSyncedAt }).from(connections).where(eq(connections.userId, userId)),
        db.select({ latest: sql<Date | null>`max(${samples.recordedAt})` }).from(samples).where(eq(samples.userId, userId)),
        getReadiness(db, userId, ctx.today, ctx.today),
      ]);
      const latestSample = freshness[0]?.latest ? new Date(freshness[0].latest) : null;
      return {
        today: ctx.today,
        user: {
          name: ctx.profile.displayName,
          age: ageOn(ctx.profile.birthDate, ctx.today),
          sex: ctx.profile.sex,
          timeZone: ctx.profile.timeZone,
          preferredUnits: ctx.profile.unitSystem,
          units: unitPreferences(ctx.profile),
        },
        storedCategories: [...ctx.consents].filter((category) => category !== "assistant_access").sort(),
        connections: links.map((link) => ({ provider: link.provider, status: link.status, lastSyncedAt: link.lastSyncedAt?.toISOString() ?? null })),
        dataSources: [...new Set(sources.map((source) => (source.device ? `${source.provider} (${source.device})` : source.provider)))].sort(),
        dataFreshness: {
          totalActivities: recent.total,
          latestActivityDate: recent.activities[0]?.localDate ?? null,
          latestHealthSampleAt: latestSample?.toISOString() ?? null,
        },
        thresholds: settings.current,
        trainingLoad: load,
        readiness: readiness[0] ? { status: readiness[0].status, reasons: readiness[0].reasons } : null,
        last7Days: week.map((sport) => ({
          sport: sport.sport,
          activities: sport.count,
          distanceKm: Number((sport.distanceM / 1000).toFixed(1)),
          hours: Number((sport.movingTimeS / 3600).toFixed(1)),
          trainingStress: Math.round(sport.trainingStress),
        })),
        ...(await nutritionOverview(db, userId, ctx.today, { alcohol: ctx.profile.alcoholTracking })),
        canChangeData: ctx.scopes.has("data:write"),
        ...(await planningOverview(db, userId, ctx.today)),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_current_time",
    title: "Get current time",
    description: "Returns the current date and time in the user's time zone. Use it to resolve \"today\", \"yesterday\" or \"this week\" before querying or logging data.",
    access: "read",
    input: {},
    run: async () => {
      const now = new Date();
      const offset = zoneOffsetSeconds(now, ctx.profile.timeZone);
      const local = new Date(now.getTime() + offset * 1000).toISOString().slice(0, 19);
      const sign = offset < 0 ? "-" : "+";
      const hhmm = `${String(Math.floor(Math.abs(offset) / 3600)).padStart(2, "0")}:${String(Math.floor((Math.abs(offset) % 3600) / 60)).padStart(2, "0")}`;
      return {
        timeZone: ctx.profile.timeZone,
        localDate: localDateInZone(now, ctx.profile.timeZone),
        localDateTime: `${local}${sign}${hhmm}`,
        weekday: new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: ctx.profile.timeZone }).format(now),
        utc: now.toISOString(),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "list_activities",
    title: "List activities",
    description:
      "Lists the user's workouts, newest first, with summary values: sport, date, duration, distance (metres), heart rate, power, training stress, " +
        "shape (a one-line description such as \"6×5 min hard, 2 min easy (45 min total)\" or \"steady 45 min easy\"; easy, moderate, hard are relative to the user's thresholds when known), and effort and feel when the user gave them. " +
      "When several sources recorded the same workout it appears once. Defaults to the last 30 days. Use get_activity for laps and zone times.",
    access: "read",
    input: {
      from: fromDate,
      to: toDate,
      sport: z.enum(SPORTS).optional().describe("Only this sport, e.g. running, cycling, swimming."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum number to return (default 30)."),
      offset: z.number().int().min(0).optional().describe("Skip this many, for paging."),
    },
    run: async (input) => {
      const range = dateRange(ctx, input.from, input.to, 30, 3660);
      const limit = input.limit ?? 30;
      const page = await listActivities(db, userId, { ...range, sport: input.sport, limit, offset: input.offset });
      return { ...range, total: page.total, returned: page.activities.length, activities: page.activities };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_activity",
    title: "Get activity",
    description:
      "Returns one workout in full: all summary values, laps, seconds in each heart-rate and power zone (lowest zone first), workIntervals (the hard stretches behind its shape: start and length in seconds, average watts, m/s or bpm), " +
        "the device, and other sources that reported the same workout. " +
      "Speeds are in metres per second, distances in metres, times in seconds.",
    access: "read",
    input: { id: uuid.describe("Activity id from list_activities.") },
    run: async ({ id }) => {
      const activity = await getActivity(db, userId, id);
      if (!activity) throw new ToolError("No activity with that id. Use list_activities to find valid ids.");
      return activity;
    },
  });

  defineTool(server, ctx, z, {
    name: "get_activity_streams",
    title: "Get activity streams",
    description:
      "Returns the recorded time series of one workout (heart rate, power, speed, cadence, altitude, distance, position, temperature), reduced to a manageable number of evenly spaced points by averaging. " +
      "Use it to analyse pacing, drift or intervals. elapsed_s is seconds since the start; a null is a missing reading. Ask only for the channels you need.",
    access: "read",
    input: {
      id: uuid.describe("Activity id from list_activities."),
      channels: z.array(z.enum(STREAM_CHANNELS)).min(1).optional().describe("Channels to return. Default: heart_rate, power, speed, altitude."),
      maxPoints: z.number().int().min(10).max(1000).optional().describe("Maximum points per channel (default 120)."),
    },
    run: async ({ id, channels, maxPoints }) => {
      const streams = await getActivityStreams(db, userId, id, { channels: channels ?? ["heart_rate", "power", "speed", "altitude"], maxPoints: maxPoints ?? 120 });
      if (!streams) throw new ToolError("No activity with that id. Use list_activities to find valid ids.");
      if (streams.totalSamples === 0) throw new ToolError("This activity has no recorded streams (for example a manual entry).");
      return streams;
    },
  });

  defineTool(server, ctx, z, {
    name: "get_training_load",
    title: "Get training load",
    description:
      "Returns training load per day: trainingStress (100 = one hour at threshold), fitness (42-day average, CTL), fatigue (7-day average, ATL) and form (fitness minus fatigue at the start of the day, TSB), " +
      "plus totals per sport for the range, and ramp: how much fitness changed in the 7 days up to the end of the range, with a status " +
      "(easing, steady, building, too_fast = more than about 6 points a week, a common sign of building up too quickly; not_enough_data). " +
      "Workouts are scored from power, else from heart rate, else from pace (running); without FTP, heart-rate thresholds or threshold pace they count as zero. " +
      "Strength sessions add fatigue but not fitness; yoga, pilates and mobility add neither. Defaults to the last 42 days.",
    access: "read",
    input: { from: fromDate, to: toDate },
    run: async (input) => {
      const range = dateRange(ctx, input.from, input.to, 42, 1100);
      const [days, bySport, ramp] = await Promise.all([
        getTrainingLoad(db, userId, range.from, range.to),
        countBySport(db, userId, range.from, range.to),
        trainingRamp(db, userId, range.to),
      ]);
      return { ...range, ramp, days, bySport };
    },
  });

  defineTool(server, ctx, z, {
    name: "list_metric_types",
    title: "List metric types",
    description: "Lists every health metric Supabody can store, with its code, unit and whether the user has any data for it. Use the codes with get_daily_metrics and log_measurement.",
    access: "read",
    input: {},
    run: async () => {
      const present = await db.selectDistinct({ metricId: samples.metricId }).from(samples).where(eq(samples.userId, userId));
      const withSamples = new Set(present.map((row) => row.metricId));
      const daily = await db.execute(sql`select distinct metric_id from daily_aggregates where user_id = ${userId}::uuid`);
      for (const row of daily.rows as Array<{ metric_id: number }>) withSamples.add(row.metric_id);
      return {
        metricTypes: METRIC_TYPES.map((type) => ({
          code: type.code,
          label: type.label,
          unit: type.unit,
          kind: type.kind,
          category: type.category,
          hasData: withSamples.has(type.id),
        })),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_daily_metrics",
    title: "Get daily health metrics",
    description:
      "Returns per-day values of health metrics such as resting_heart_rate, hrv_rmssd, weight, steps or body_fat_percentage. For each day: the headline value " +
      "(the total for cumulative metrics like steps, the last reading for body metrics like weight, otherwise the average), min, max, and which source it came from. " +
      "Days without data are absent, never zero. Defaults to the last 30 days. Call list_metric_types for valid codes.",
    access: "read",
    input: {
      metrics: z.array(z.string()).min(1).max(12).describe("Metric codes, e.g. [\"resting_heart_rate\", \"hrv_rmssd\", \"weight\"]."),
      from: fromDate,
      to: toDate,
    },
    run: async (input) => {
      const unknown = input.metrics.filter((code) => !metricByCode(code));
      if (unknown.length) throw new ToolError(`Unknown metric code(s): ${unknown.join(", ")}. Call list_metric_types for valid codes.`);
      const clinical = input.metrics.filter((code) => CLINICAL_METRIC_CODES.has(code));
      if (clinical.length && !ctx.scopes.has("clinical:read")) {
        throw new ToolError(`This connection is not allowed to read clinical readings (${clinical.join(", ")}). The user can allow it by reconnecting Supabody and ticking clinical readings.`);
      }
      const range = dateRange(ctx, input.from, input.to, 30, 1100);
      const metrics = await getDailyMetrics(db, userId, input.metrics, range.from, range.to);
      return { ...range, units: Object.fromEntries(input.metrics.map((code) => [code, metricByCode(code)!.unit])), metrics };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_sleep",
    title: "Get sleep",
    description:
      "Returns the user's nights and naps by wake-up date: bed and wake times, time asleep and in each stage (seconds), efficiency and the device's sleep score, " +
      "plus other device scores for those days (readiness, recovery, body battery). Defaults to the last 14 days.",
    access: "read",
    input: {
      from: fromDate,
      to: toDate,
      includeStages: z.boolean().optional().describe("Include the stage-by-stage timeline of each night (large). Default false."),
    },
    run: async (input) => {
      const range = dateRange(ctx, input.from, input.to, 14, 370);
      const [nights, scores] = await Promise.all([
        getSleep(db, userId, range.from, range.to, { includeStages: input.includeStages ?? false }),
        getScores(db, userId, range.from, range.to),
      ]);
      return { ...range, nights, otherScores: scores.filter((score) => score.kind !== "sleep") };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_athlete_settings",
    title: "Get athlete settings",
    description:
      "Returns the user's thresholds in force today (FTP, threshold and maximum heart rate, resting heart rate, threshold pace), the heart-rate and power zones derived from them, " +
      "and the history of earlier values. A null threshold means it is unknown; training stress cannot be computed without FTP or threshold heart rate. " +
      "suggestions lists thresholds that the user's own workouts of the last 90 days show to be out of date (only increases), each with the reason and the workout behind it. " +
      "Explain a suggestion in plain words and apply it with set_athlete_settings only after the user agrees. " +
      "strengthMaxes lists the user's lifter maxes (one-rep max, training max, history, and the best estimate from their own sets in the last 180 days); set them with update_max. weightStepKg is the step planned weights are rounded to.",
    access: "read",
    input: {},
    run: async () => ({
      ...(await getAthleteSettings(db, userId, ctx.today)),
      suggestions: await getThresholdSuggestions(db, userId, ctx.today),
      strengthMaxes: await listMaxes(db, userId, ctx.today),
      weightStepKg: Math.round(stepOf(ctx) * 1000) / 1000,
    }),
  });

  defineTool(server, ctx, z, {
    name: "list_notes",
    title: "List notes",
    description:
      "Lists notes you (the assistant) saved about this user in earlier conversations: goals, injuries, preferences, plans agreed, things to follow up. " +
      "Check these at the start of a conversation about training. Newest first.",
    access: "read",
    input: {
      search: z.string().min(1).max(100).optional().describe("Only notes whose title or text contains this."),
      tag: z.string().min(1).max(40).optional().describe("Only notes with this tag."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum number to return (default 30)."),
    },
    run: async (input) => {
      const pattern = input.search ? `%${input.search.replace(/[\\%_]/g, "\\$&")}%` : null;
      const rows = await db
        .select()
        .from(notes)
        .where(
          and(
            eq(notes.userId, userId),
            pattern ? or(ilike(notes.title, pattern), ilike(notes.body, pattern)) : undefined,
            input.tag ? sql`${notes.tags} @> ${JSON.stringify([input.tag])}::jsonb` : undefined,
          ),
        )
        .orderBy(desc(notes.updatedAt))
        .limit(input.limit ?? 30);
      return { notes: rows.map((note) => ({ id: note.id, title: note.title, body: note.body, tags: note.tags, updatedAt: note.updatedAt.toISOString() })) };
    },
  });

  defineTool(server, ctx, z, {
    name: "list_changes",
    title: "List changes made by assistants",
    description: "Lists recent changes made to the user's data through AI assistants, and the user's own strength-training changes in the Supabody app (by: \"app\"), newest first, each with an id that undo_change accepts.",
    access: "read",
    input: { limit: z.number().int().min(1).max(100).optional().describe("Maximum number to return (default 20).") },
    run: async ({ limit }) => {
      const rows = await db.select().from(auditLog).where(eq(auditLog.userId, userId)).orderBy(desc(auditLog.id)).limit(limit ?? 20);
      return {
        changes: rows.map((row) => ({
          id: row.id,
          at: row.at.toISOString(),
          tool: row.tool,
          by: row.actor === "web" ? "app" : "assistant",
          action: row.action,
          entityType: row.entityType,
          entityId: row.entityId,
          before: row.before,
          after: row.after,
          undone: row.undoneAt !== null,
        })),
      };
    },
  });
}

