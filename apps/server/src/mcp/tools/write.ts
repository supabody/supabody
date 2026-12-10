import { revertMax } from "../../strength/maxes.js";
import { revertProgram } from "../../strength/programs.js";
import { randomUUID } from "node:crypto";
import { type ConsentCategory, type MetricCode, SPORTS, SUB_SPORTS, WELLBEING_SCALES, metricByCode, metricById } from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { athleteSettingsInput, deleteAthleteSettings, setAthleteSettings } from "../../athlete.js";
import { auditLog, dataSources, events, notes, samples, sourcePriorities, workoutDetails } from "../../db/schema/index.js";
import { parseUserTime, zoneOffsetSeconds } from "../../ingest/time.js";
import { DEFAULT_PROVIDER_RANK, createIngestContext, deleteSample, linkDuplicateWorkouts, recomputeDailyLoad, recomputeWorkoutMetrics, writeBatch } from "../../ingest/writer.js";
import { getActivity } from "../../read/activities.js";
import { type ToolContext, ToolError, audit, defineTool } from "../context.js";
import { revertMealPlan } from "./meal-plan.js";
import { revertNutrition } from "./nutrition.js";
import { enteredAs, measurementNote, measurementUnit, revertBody, storedValue } from "./body.js";
import { revertStrength } from "./strength.js";
import { rematchPlanned } from "../../planning/match.js";
import { PLANNING_ENTITIES, revertPlanning } from "./planning.js";
import { revertMealImport } from "./import-export.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Not a valid id");
export const when = z
  .string()
  .describe("When, as local time in the user's time zone (\"2026-12-02T07:30\"), a bare date (\"2026-12-02\"), or an exact instant with offset (\"2026-12-02T07:30:00+02:00\").");

const CONSENT_LABEL: Record<ConsentCategory, string> = {
  activity: "Activities",
  health_metrics: "Health metrics",
  sleep: "Sleep",
  body: "Body measurements",
  nutrition: "Nutrition",
  reproductive_health: "Reproductive health",
  clinical_readings: "Clinical readings",
  assistant_access: "AI assistant access",
};

/** Metrics a person can meaningfully report by hand, with the range accepted as plausible. */
export const LOGGABLE: Partial<Record<MetricCode, [min: number, max: number]>> = {
  weight: [20, 400],
  height: [50, 260],
  body_fat_percentage: [2, 70],
  lean_body_mass: [15, 200],
  skeletal_muscle_mass: [5, 120],
  bone_mass: [0.5, 10],
  body_water_percentage: [20, 85],
  body_temperature: [32, 43],
  resting_heart_rate: [25, 120],
  hrv_rmssd: [1, 300],
  hrv_sdnn: [1, 400],
  oxygen_saturation: [50, 100],
  respiratory_rate: [4, 60],
  vo2_max: [10, 100],
  blood_glucose: [20, 600],
  blood_pressure_systolic: [50, 260],
  blood_pressure_diastolic: [30, 160],
  // Tape measurements in cm. The ranges only catch slips such as millimetres typed as centimetres.
  waist_circumference: [30, 300],
  hip_circumference: [40, 300],
  neck_circumference: [15, 100],
  chest_circumference: [40, 300],
  shoulder_circumference: [50, 300],
  upper_arm_circumference: [10, 100],
  forearm_circumference: [10, 80],
  thigh_circumference: [20, 160],
  calf_circumference: [10, 120],
  // One workout or activity period per entry.
  active_energy: [1, 10_000],
  ...Object.fromEntries(Object.entries(WELLBEING_SCALES).map(([code, scale]) => [code, [scale.min, scale.max]])),
};
export const LOGGABLE_CODES = Object.keys(LOGGABLE) as [MetricCode, ...MetricCode[]];
const LOGGABLE_HELP = LOGGABLE_CODES.filter((code) => !WELLBEING_SCALES[code]).map((code) => `${code} (${metricByCode(code)!.unit})`).join(", ");
const WELLBEING_HELP = Object.entries(WELLBEING_SCALES).map(([code, scale]) => `${code} (${scale.meaning})`).join("; ");

const RANKABLE = ["garmin", "apple_health", "intervals_icu", "file", "manual", "assistant"] as const;

export function userTime(ctx: ToolContext, text: string | undefined) {
  // "Now" is filed under the user's own clock and day, not UTC's.
  if (text === undefined) {
    const instant = new Date();
    return { instant, utcOffsetSeconds: zoneOffsetSeconds(instant, ctx.profile.timeZone) };
  }
  const parsed = parseUserTime(text, ctx.profile.timeZone);
  if (!parsed) throw new ToolError(`"${text}" is not a time I can read. Use local time like 2026-12-02T07:30, or a date like 2026-12-02.`);
  // A bare date stands for "some time that day" (stored as noon), so today's date is fine in the morning too.
  const bareDate = /^\d{4}-\d{2}-\d{2}$/.test(text.trim());
  if (bareDate ? text.trim() > ctx.today : parsed.instant.getTime() > Date.now() + 5 * 60_000) throw new ToolError(`${text} is in the future. Call get_current_time to check today's date in the user's time zone.`);
  return parsed;
}

/** The single data source that holds everything this user's assistants enter by hand. */
export async function assistantSourceId(ctx: ToolContext): Promise<string> {
  const [row] = await ctx.db
    .insert(dataSources)
    .values({ userId: ctx.userId, provider: "assistant", key: "default" })
    .onConflictDoUpdate({ target: [dataSources.userId, dataSources.provider, dataSources.key], set: { connectionId: null } })
    .returning({ id: dataSources.id });
  return row!.id;
}

export function needConsent(ctx: ToolContext, category: ConsentCategory): void {
  if (ctx.consents.has(category)) return;
  throw new ToolError(
    `The user has not allowed Supabody to store "${CONSENT_LABEL[category]}" data, so nothing was saved. They can switch it on in Supabody under Settings → Privacy and data.`,
  );
}

async function ownedWorkout(ctx: ToolContext, id: string) {
  const [row] = await ctx.db
    .select({ event: events, details: workoutDetails })
    .from(events)
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .where(and(eq(events.id, id), eq(events.userId, ctx.userId), eq(events.category, "workout")));
  if (!row) throw new ToolError("No activity with that id. Use list_activities to find valid ids.");
  return row;
}

/** After an activity appears or disappears, re-decide which copy of each affected workout is shown and rebuild training load. */
async function relinkAround(ctx: ToolContext, eventId: string): Promise<void> {
  const followers = await ctx.db.select({ id: events.id }).from(events).where(and(eq(events.userId, ctx.userId), eq(events.duplicateOf, eventId)));
  await ctx.db.update(events).set({ duplicateOf: null }).where(and(eq(events.userId, ctx.userId), eq(events.duplicateOf, eventId)));
  for (const follower of followers) await linkDuplicateWorkouts(ctx.db, ctx.userId, follower.id);
  const [self] = await ctx.db.select({ deletedAt: events.deletedAt }).from(events).where(eq(events.id, eventId));
  if (self && self.deletedAt === null) await linkDuplicateWorkouts(ctx.db, ctx.userId, eventId);
  await recomputeDailyLoad(ctx.db, ctx.userId, ctx.profile.timeZone);
  await rematchPlanned(ctx.db, ctx.userId, { eventIds: [eventId] });
}

async function setActivityDeleted(ctx: ToolContext, id: string, deleted: boolean): Promise<void> {
  await ctx.db
    .update(events)
    .set({ deletedAt: deleted ? new Date() : null, duplicateOf: null, updatedAt: new Date() })
    .where(and(eq(events.id, id), eq(events.userId, ctx.userId)));
  await relinkAround(ctx, id);
}

async function readRanks(ctx: ToolContext): Promise<Record<string, number>> {
  const rows = await ctx.db.select().from(sourcePriorities).where(eq(sourcePriorities.userId, ctx.userId));
  return Object.fromEntries(rows.map((row) => [row.provider, row.rank]));
}

async function writeRanks(ctx: ToolContext, ranks: Record<string, number>): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await tx.delete(sourcePriorities).where(eq(sourcePriorities.userId, ctx.userId));
    const rows = Object.entries(ranks).map(([provider, rank]) => ({ userId: ctx.userId, provider, rank }));
    if (rows.length) await tx.insert(sourcePriorities).values(rows);
  });
  // The ranking decides which copy of a doubly-recorded workout is shown.
  const linked = await ctx.db.select({ id: events.id }).from(events).where(and(eq(events.userId, ctx.userId), isNotNull(events.duplicateOf), isNull(events.deletedAt)));
  for (const { id } of linked) await linkDuplicateWorkouts(ctx.db, ctx.userId, id);
  await recomputeDailyLoad(ctx.db, ctx.userId, ctx.profile.timeZone);
  // Planned workouts matched to a copy that is now hidden move to the copy that is shown.
  await rematchPlanned(ctx.db, ctx.userId);
}

function effectiveOrder(ranks: Record<string, number>): string[] {
  const rank = (provider: string) => ranks[provider] ?? DEFAULT_PROVIDER_RANK[provider] ?? 70;
  return [...RANKABLE].sort((a, b) => rank(a) - rank(b));
}

export interface MeasurementKey {
  dataSourceId: string;
  metricId: number;
  recordedAt: string;
  utcOffsetSeconds: number;
}

export async function putMeasurement(ctx: ToolContext, key: MeasurementKey, value: number, note: string | null = null): Promise<void> {
  const ingest = await createIngestContext(ctx.db, ctx.userId, { provider: "assistant" });
  await writeBatch(ingest, {
    samples: [{ metric: metricById(key.metricId)!.code as MetricCode, recordedAt: new Date(key.recordedAt), utcOffsetSeconds: key.utcOffsetSeconds, value, note }],
  });
}

export function registerWriteTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "log_measurement",
    title: "Log a measurement",
    description:
      "Records a body or health reading the user tells you about: this morning's weight, a tape measurement such as waist or thigh, a blood-pressure reading, the active energy (kcal burned) of one workout that no device recorded, or how they feel today. " +
      `Values are stored in these units: ${LOGGABLE_HELP}. Weights may be given in lb and lengths in in by passing unit; Supabody converts. Convert Fahrenheit or mmol/L yourself first. ` +
      `How the user feels is a whole-number score: ${WELLBEING_HELP}. Log these from a short morning check-in; they feed get_readiness. ` +
      "Logging the same metric at the same time again replaces the earlier value; use update_measurement to correct an entry and list_measurements to see entries. Blood pressure takes two calls (systolic and diastolic) with the same time. " +
      "Readings from connected devices arrive on their own and must not be logged again. Measurements are recorded as given, without targets or interpretation.",
    access: "write",
    input: {
      metric: z.enum(LOGGABLE_CODES).describe("What was measured."),
      value: z.number().describe("The reading, in the unit listed for this metric, or in the unit you pass."),
      unit: measurementUnit.optional(),
      at: when.optional().describe("When it was measured. Leave out for \"just now\". Local time like 2026-12-02T07:30, or a date."),
      note: measurementNote.optional(),
    },
    run: async (input) => {
      const type = metricByCode(input.metric)!;
      const value = storedValue(input.metric, input.value, input.unit);
      needConsent(ctx, type.category === "clinical" ? "clinical_readings" : type.category === "body" ? "body" : "health_metrics");
      const time = userTime(ctx, input.at);
      // Whole seconds, so the same stated time always addresses the same reading.
      const recordedAt = new Date(Math.floor(time.instant.getTime() / 1000) * 1000);
      const key: MeasurementKey = { dataSourceId: await assistantSourceId(ctx), metricId: type.id, recordedAt: recordedAt.toISOString(), utcOffsetSeconds: time.utcOffsetSeconds };
      const [previous] = await db
        .select({ value: samples.value, note: samples.note })
        .from(samples)
        .where(and(eq(samples.dataSourceId, key.dataSourceId), eq(samples.metricId, key.metricId), eq(samples.recordedAt, recordedAt)));
      const note = input.note?.trim() || null;
      await putMeasurement(ctx, key, value, note);
      const changeId = await audit(ctx, {
        tool: "log_measurement",
        entityType: "measurement",
        entityId: `${input.metric}@${key.recordedAt}`,
        action: previous ? "update" : "create",
        before: previous ? { ...key, value: previous.value, note: previous.note } : null,
        after: { ...key, value, note },
      });
      return { saved: true, metric: input.metric, value, unit: type.unit, ...enteredAs(input.value, input.unit, type.unit), at: key.recordedAt, ...(note ? { note } : {}), replacedValue: previous?.value ?? null, changeId };
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_measurement",
    title: "Delete a logged measurement",
    description:
      "Removes a reading that was entered through an assistant (not one from a device). Give the metric and the exact time it was logged at, as returned by log_measurement or list_changes.",
    access: "write",
    destructive: true,
    input: {
      metric: z.enum(LOGGABLE_CODES).describe("What was measured."),
      at: when,
    },
    run: async (input) => {
      const type = metricByCode(input.metric)!;
      const time = parseUserTime(input.at, ctx.profile.timeZone);
      if (!time) throw new ToolError(`"${input.at}" is not a time I can read.`);
      const recordedAt = new Date(Math.floor(time.instant.getTime() / 1000) * 1000);
      const dataSourceId = await assistantSourceId(ctx);
      const [stored] = await db.select().from(samples).where(and(eq(samples.dataSourceId, dataSourceId), eq(samples.metricId, type.id), eq(samples.recordedAt, recordedAt)));
      if (!stored) throw new ToolError(`No assistant-entered ${type.label.toLowerCase()} reading at ${recordedAt.toISOString()}. Readings from devices cannot be deleted here; list_changes shows what assistants have logged.`);
      await deleteSample(db, userId, { dataSourceId, metricId: type.id, recordedAt });
      const key: MeasurementKey = { dataSourceId, metricId: type.id, recordedAt: recordedAt.toISOString(), utcOffsetSeconds: stored.utcOffsetSeconds ?? time.utcOffsetSeconds };
      const changeId = await audit(ctx, { tool: "delete_measurement", entityType: "measurement", entityId: `${input.metric}@${key.recordedAt}`, action: "delete", before: { ...key, value: stored.value, note: stored.note } });
      return { deleted: true, metric: input.metric, value: stored.value, at: key.recordedAt, changeId };
    },
  });

  defineTool(server, ctx, z, {
    name: "log_activity",
    title: "Log a manual activity",
    description:
      "Records a workout that no device captured, from what the user tells you (e.g. \"45 minutes easy run, about 8 km\"). Only the sport, start and duration are required; leave out anything the user did not state rather than guessing. " +
      "For a gym or strength session with exercises and sets, use log_strength_workout instead, so the sets are kept. " +
      "Do not use it for workouts that a connected device or an uploaded file already provides: check list_activities for that day first.",
    access: "write",
    input: {
      sport: z.enum(SPORTS).describe("Sport."),
      subSport: z.enum(SUB_SPORTS).optional().describe("More specific type, e.g. trail, indoor_cycling, treadmill."),
      startAt: when,
      durationS: z.number().int().min(60).max(48 * 3600).describe("Duration in seconds."),
      name: z.string().min(1).max(120).optional().describe("Short title."),
      distanceM: z.number().min(0).max(1_000_000).optional().describe("Distance in metres."),
      elevationGainM: z.number().min(0).max(20_000).optional().describe("Total climb in metres."),
      avgHrBpm: z.number().min(30).max(230).optional().describe("Average heart rate."),
      maxHrBpm: z.number().min(30).max(240).optional().describe("Maximum heart rate."),
      avgPowerW: z.number().min(0).max(1500).optional().describe("Average power in watts."),
      energyKcal: z.number().min(0).max(20_000).optional().describe("Energy burned in kilocalories."),
      trainingStress: z.number().min(0).max(1000).optional().describe("Training stress to use if it cannot be computed (100 = one hour at threshold). Leave out unless the user gives one."),
    },
    run: async (input) => {
      needConsent(ctx, "activity");
      const start = userTime(ctx, input.startAt);
      const externalId = randomUUID();
      const ingest = await createIngestContext(db, userId, { provider: "assistant" });
      const result = await writeBatch(ingest, {
        workouts: [
          {
            externalId,
            startAt: start.instant,
            endAt: new Date(start.instant.getTime() + input.durationS * 1000),
            utcOffsetSeconds: start.utcOffsetSeconds,
            timeZone: ctx.profile.timeZone,
            entryMethod: "assistant",
            name: input.name ?? null,
            sport: input.sport,
            subSport: input.subSport ?? "generic",
            summary: {
              elapsedTimeS: input.durationS,
              movingTimeS: input.durationS,
              distanceM: input.distanceM ?? null,
              elevationGainM: input.elevationGainM ?? null,
              avgHrBpm: input.avgHrBpm ?? null,
              maxHrBpm: input.maxHrBpm ?? null,
              avgPowerW: input.avgPowerW ?? null,
              avgSpeedMps: input.distanceM ? input.distanceM / input.durationS : null,
              energyKcal: input.energyKcal ?? null,
              providerTrainingStress: input.trainingStress ?? null,
            },
          },
        ],
      });
      const id = result.workoutIds[0]!;
      const activity = (await getActivity(db, userId, id))!;
      const changeId = await audit(ctx, { tool: "log_activity", entityType: "activity", entityId: id, action: "create", after: { name: activity.name, sport: activity.sport, startAt: activity.startAt } });
      return {
        saved: true,
        changeId,
        activity,
        ...(activity.alsoReportedBy.some((copy) => copy.primary)
          ? { warning: "Another source already recorded a workout at this time, so that recording is shown instead of this entry. If this was a mistake, call undo_change with this changeId." }
          : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "update_activity",
    title: "Update an activity",
    description:
      "Changes the title, sport or sub-sport of a workout (for example when the watch recorded a trail run as a hike), or records how it felt: effort (how hard, 1–10: 1 very easy, " +
      "3 easy, 5 moderate, 7 hard, 9 very hard, 10 maximal) and feel (how the user felt, 1 awful, 2 poor, 3 normal, 4 good, 5 great). Ask the user for these after a workout; " +
      "effort also scores workouts that have no heart rate or power. Pass null to clear one. Recorded values (time, distance, heart rate) cannot be changed. " +
      "The change survives later syncs from the device.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.describe("Activity id from list_activities."),
      name: z.string().min(1).max(120).optional().describe("New title."),
      sport: z.enum(SPORTS).optional().describe("New sport."),
      subSport: z.enum(SUB_SPORTS).optional().describe("New sub-sport. Reset to generic when the sport changes and this is left out."),
      effort: z.number().int().min(1).max(10).nullable().optional().describe("How hard the session was, 1–10 (RPE). null clears it."),
      feel: z.number().int().min(1).max(5).nullable().optional().describe("How the user felt, 1 awful to 5 great. null clears it."),
    },
    run: async (input) => {
      if (input.name === undefined && input.sport === undefined && input.subSport === undefined && input.effort === undefined && input.feel === undefined) {
        throw new ToolError("Give at least one of name, sport, subSport, effort or feel.");
      }
      const { event, details } = await ownedWorkout(ctx, input.id);
      if (event.deletedAt) throw new ToolError("That activity is deleted. Undo the deletion first (list_changes, then undo_change).");
      const before = { name: event.name, sport: details.sport, subSport: details.subSport, perceivedEffort: details.perceivedEffort, feel: details.feel, editedFields: event.editedFields };
      const sportChanged = input.sport !== undefined || input.subSport !== undefined;
      const after = {
        name: input.name ?? event.name,
        sport: input.sport ?? details.sport,
        subSport: input.subSport ?? (input.sport && input.sport !== details.sport ? "generic" : details.subSport),
        perceivedEffort: input.effort === undefined ? details.perceivedEffort : input.effort,
        feel: input.feel === undefined ? details.feel : input.feel,
        editedFields: [...new Set([...event.editedFields, ...(input.name !== undefined ? ["name"] : []), ...(sportChanged ? ["sport"] : [])])],
      };
      await applyActivityFields(ctx, input.id, after);
      const changeId = await audit(ctx, { tool: "update_activity", entityType: "activity", entityId: input.id, action: "update", before, after });
      return { saved: true, changeId, activity: await getActivity(db, userId, input.id) };
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_activity",
    title: "Delete an activity",
    description:
      "Removes a workout from the user's history and training load, e.g. a watch left running or an accidental recording. Confirm with the user first. " +
      "It can be restored with undo_change. If another source recorded the same workout, that copy is shown instead; delete it too if the workout should disappear entirely.",
    access: "write",
    destructive: true,
    input: { id: uuid.describe("Activity id from list_activities.") },
    run: async ({ id }) => {
      const { event, details } = await ownedWorkout(ctx, id);
      if (event.deletedAt) throw new ToolError("That activity is already deleted.");
      const copies = (await getActivity(db, userId, id))!.alsoReportedBy;
      await setActivityDeleted(ctx, id, true);
      const changeId = await audit(ctx, { tool: "delete_activity", entityType: "activity", entityId: id, action: "delete", before: { name: event.name, sport: details.sport, startAt: event.startAt.toISOString() } });
      return { deleted: true, changeId, remainingCopiesFromOtherSources: copies.map((copy) => ({ id: copy.id, source: copy.source })) };
    },
  });

  defineTool(server, ctx, z, {
    name: "set_athlete_settings",
    title: "Set athlete thresholds",
    description:
      "Records the user's thresholds from a given date: FTP, threshold heart rate, maximum heart rate, resting heart rate, threshold pace, and optional custom zones. " +
      "Give only the values that changed; the others carry over. Workouts from that date on are re-scored and training load is rebuilt, so use the date of the test, not today, when it was earlier. " +
      "Setting a value to null marks it as unknown.",
    access: "write",
    destructive: true,
    input: athleteSettingsInput.shape,
    run: async (input) => {
      if (input.effectiveFrom > ctx.today) throw new ToolError(`effectiveFrom (${input.effectiveFrom}) is in the future; today is ${ctx.today} for the user.`);
      const { stored, previous } = await setAthleteSettings(db, userId, input);
      const changeId = await audit(ctx, { tool: "set_athlete_settings", entityType: "athlete_settings", entityId: stored.id, action: previous ? "update" : "create", before: previous, after: stored });
      const settings = Object.fromEntries(Object.entries(stored).filter(([field]) => !["id", "userId", "createdAt"].includes(field)));
      return { saved: true, changeId, settings, note: "Workouts from this date on were re-scored and training load was rebuilt." };
    },
  });

  defineTool(server, ctx, z, {
    name: "save_note",
    title: "Save a note",
    description:
      "Saves something worth remembering in later conversations: an injury, a preference, an agreement, a follow-up. Notes are visible to the user and to every assistant they connect. " +
      "Target events and other training goals go in set_goal, the schedule in save_plan and plan_workouts, and nutrition targets in set_nutrition_goals, not in notes. " +
      "Pass an id to replace an existing note instead of creating a duplicate; check list_notes first. Keep each note about one topic.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.optional().describe("Id of the note to replace. Leave out to create a new one."),
      title: z.string().min(1).max(120).describe("Short title, e.g. \"Left knee: no downhill running until January\"."),
      body: z.string().min(1).max(8000).describe("The note text."),
      tags: z.array(z.string().min(1).max(40)).max(8).optional().describe("Optional labels such as injury, preference, agreement, follow-up."),
    },
    run: async (input) => {
      if (input.id) {
        const [before] = await db.select().from(notes).where(and(eq(notes.id, input.id), eq(notes.userId, userId)));
        if (!before) throw new ToolError("No note with that id. Use list_notes to find valid ids, or leave id out to create a note.");
        const after = { title: input.title, body: input.body, tags: input.tags ?? before.tags };
        await db.update(notes).set({ ...after, updatedAt: new Date() }).where(eq(notes.id, input.id));
        const changeId = await audit(ctx, { tool: "save_note", entityType: "note", entityId: input.id, action: "update", before: { title: before.title, body: before.body, tags: before.tags }, after });
        return { saved: true, id: input.id, changeId };
      }
      const after = { title: input.title, body: input.body, tags: input.tags ?? [] };
      const [row] = await db.insert(notes).values({ userId, ...after }).returning({ id: notes.id });
      const changeId = await audit(ctx, { tool: "save_note", entityType: "note", entityId: row!.id, action: "create", after });
      return { saved: true, id: row!.id, changeId };
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_note",
    title: "Delete a note",
    description: "Deletes a saved note that is no longer true or useful. It can be restored with undo_change.",
    access: "write",
    destructive: true,
    input: { id: uuid.describe("Note id from list_notes.") },
    run: async ({ id }) => {
      const [before] = await db.delete(notes).where(and(eq(notes.id, id), eq(notes.userId, userId))).returning();
      if (!before) throw new ToolError("No note with that id. Use list_notes to find valid ids.");
      const changeId = await audit(ctx, { tool: "delete_note", entityType: "note", entityId: id, action: "delete", before: { title: before.title, body: before.body, tags: before.tags } });
      return { deleted: true, changeId };
    },
  });

  defineTool(server, ctx, z, {
    name: "set_source_priority",
    title: "Set source priority",
    description:
      "Sets which source wins when several report the same workout or the same day's metric. Give the sources best first; any left out keep their default position after the ones listed. " +
      `Sources: ${RANKABLE.join(", ")} ("file" is uploaded files, "assistant" is data entered through assistants). Call with an empty list to restore the defaults.`,
    access: "write",
    destructive: true,
    input: { order: z.array(z.enum(RANKABLE)).max(RANKABLE.length).describe("Sources, most trusted first.") },
    run: async ({ order }) => {
      if (new Set(order).size !== order.length) throw new ToolError("Each source may appear only once.");
      const before = await readRanks(ctx);
      const after = Object.fromEntries(order.map((provider, index) => [provider, index + 1]));
      await writeRanks(ctx, after);
      const changeId = await audit(ctx, { tool: "set_source_priority", entityType: "source_priority", entityId: userId, action: "update", before, after });
      return { saved: true, changeId, order: effectiveOrder(after) };
    },
  });

  defineTool(server, ctx, z, {
    name: "undo_change",
    title: "Undo a change",
    description:
      "Reverses one change made through an assistant: removes what was created, restores what was deleted, or puts back the previous values. Get the id from the changeId a write tool returned or from list_changes. " +
      "A change can be undone once; if the same record was changed again later, undo the later change first.",
    access: "write",
    destructive: true,
    input: { changeId: z.number().int().positive().describe("Change id.") },
    run: async ({ changeId }) => {
      const [change] = await db.select().from(auditLog).where(and(eq(auditLog.id, changeId), eq(auditLog.userId, userId)));
      if (!change) throw new ToolError("No change with that id. Use list_changes to find valid ids.");
      if (change.undoneAt) throw new ToolError("That change has already been undone.");
      const [latest] = await db
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(and(eq(auditLog.userId, userId), eq(auditLog.entityType, change.entityType), eq(auditLog.entityId, change.entityId), isNull(auditLog.undoneAt)))
        .orderBy(desc(auditLog.id))
        .limit(1);
      const latestId = latest!.id;
      if (latestId !== change.id) throw new ToolError(`This record was changed again later (change ${latestId}). Undo that change first.`);
      await revert(ctx, change);
      await db.update(auditLog).set({ undoneAt: new Date() }).where(eq(auditLog.id, change.id));
      return { undone: true, changeId, tool: change.tool, entityType: change.entityType, entityId: change.entityId };
    },
  });
}

async function applyActivityFields(
  ctx: ToolContext,
  id: string,
  fields: { name: string | null; sport: string; subSport: string; editedFields: string[]; perceivedEffort?: number | null; feel?: number | null },
): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await tx.update(events).set({ name: fields.name, editedFields: fields.editedFields, updatedAt: new Date() }).where(and(eq(events.id, id), eq(events.userId, ctx.userId)));
    await tx
      .update(workoutDetails)
      .set({
        sport: fields.sport,
        subSport: fields.subSport,
        // Changes recorded before effort and feel existed leave them as they are.
        ...(fields.perceivedEffort !== undefined ? { perceivedEffort: fields.perceivedEffort } : {}),
        ...(fields.feel !== undefined ? { feel: fields.feel } : {}),
      })
      .where(eq(workoutDetails.eventId, id));
  });
  // The sport decides how the workout counts towards load, and effort can score it: refresh both.
  await recomputeWorkoutMetrics(ctx.db, ctx.userId, undefined, [id]);
  await recomputeDailyLoad(ctx.db, ctx.userId, ctx.profile.timeZone);
  await rematchPlanned(ctx.db, ctx.userId, { eventIds: [id] });
}

async function revert(ctx: ToolContext, change: typeof auditLog.$inferSelect): Promise<void> {
  const { db, userId } = ctx;
  /* eslint-disable @typescript-eslint/no-explicit-any -- before/after are JSON snapshots written by the tools above */
  const before = change.before as any;
  const after = change.after as any;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  if (await revertMealImport(ctx, change)) return;
  if (await revertNutrition(ctx, change)) return;
  if (await revertMealPlan(ctx, change)) return;
  if (await revertBody(ctx, change)) return;
  switch (change.entityType) {
    case "measurement": {
      const key = (after ?? before) as MeasurementKey;
      const remove = (at: MeasurementKey) => deleteSample(db, userId, { dataSourceId: at.dataSourceId, metricId: at.metricId, recordedAt: new Date(at.recordedAt) });
      // What the change left behind is taken away first (it may sit at another time than before), then the earlier reading is put back.
      if (after && (await remove(key)) === null) throw new ToolError("That reading is no longer at that time: it was moved or removed by a later change. Use list_changes to find and undo the later change.");
      if (before) await putMeasurement(ctx, before as MeasurementKey, before.value as number, (before.note as string | null | undefined) ?? null);
      return;
    }
    case "activity": {
      if (change.action === "create") return setActivityDeleted(ctx, change.entityId, true);
      if (change.action === "delete") return setActivityDeleted(ctx, change.entityId, false);
      // Only the marks this change added are taken back: marks set by other edits since (e.g. the exercises) stay.
      const added = ((after?.editedFields ?? []) as string[]).filter((field) => !(before.editedFields as string[]).includes(field));
      const [current] = await db.select({ editedFields: events.editedFields }).from(events).where(and(eq(events.id, change.entityId), eq(events.userId, userId)));
      return applyActivityFields(ctx, change.entityId, { ...before, editedFields: (current?.editedFields ?? []).filter((field) => !added.includes(field)) });
    }
    case "athlete_settings": {
      if (!before) return deleteAthleteSettings(db, userId, change.entityId, after.effectiveFrom as string);
      await setAthleteSettings(db, userId, {
        effectiveFrom: before.effectiveFrom,
        ftpW: before.ftpW,
        thresholdHrBpm: before.thresholdHrBpm,
        maxHrBpm: before.maxHrBpm,
        restingHrBpm: before.restingHrBpm,
        thresholdPaceMps: before.thresholdPaceMps,
        hrZoneBoundsBpm: before.hrZoneBoundsBpm,
        powerZoneBoundsW: before.powerZoneBoundsW,
      });
      return;
    }
    case "note": {
      if (change.action === "create") await db.delete(notes).where(and(eq(notes.id, change.entityId), eq(notes.userId, userId)));
      else if (change.action === "delete") await db.insert(notes).values({ id: change.entityId, userId, ...before });
      else await db.update(notes).set({ ...before, updatedAt: new Date() }).where(and(eq(notes.id, change.entityId), eq(notes.userId, userId)));
      return;
    }
    case "strength":
      return revertStrength(ctx, change);
    case "lifter_max":
      return revertMax(ctx, change);
    case "program_enrollment":
      return revertProgram(ctx, change);
    case "source_priority":
      return writeRanks(ctx, before as Record<string, number>);
    default:
      if (PLANNING_ENTITIES.has(change.entityType)) return revertPlanning(ctx, change);
      throw new ToolError("This kind of change cannot be undone automatically.");
  }
}

