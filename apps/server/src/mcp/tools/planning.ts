import { withLoads } from "../../strength/maxes.js";
import { randomUUID } from "node:crypto";
import { GOAL_PRIORITIES, PLAN_STATUSES, SPORTS, SUB_SPORTS, WORKOUT_ENVIRONMENTS, strengthPrescriptionSchema, workoutStructureSchema } from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { COURSE_PROFILES, COURSE_SURFACES, type auditLog, WEEKDAYS, dailyLoad, events, goals, plannedWorkoutPushes, plannedWorkouts, INJURY_HISTORY, INTENSITY_PREFERENCE, TRAINING_EXPERIENCE, TRAINING_EXTRAS, type TrainingProfile, VOLUME_PREFERENCE, trainingAvailability, trainingPlans, trainingProfiles, workoutTemplates } from "../../db/schema/index.js";
import { addDays } from "../../ingest/time.js";
import { LOAD_PER_HOUR, mondayOf, planTargets } from "../../metrics/plan-targets.js";
import { estimateRaceRange } from "../../metrics/race.js";
import { runningBase } from "../../metrics/running-base.js";
import { listRuns, raceEfforts } from "../../read/running.js";
import { availabilityView, availabilityWarnings, availableHours, readAvailability } from "../../planning/availability.js";
import { rematchPlanned } from "../../planning/match.js";
import { getProjectedLoad, loadAtStartOf } from "../../planning/projection.js";
import {
  type PlannedRow, type PlannedView, type TemplateSnapshot, currentPlan, getPlanned, goalView, listGoals, listPlanned, planView, readBlocks, restoreTemplate, reviveRows,
  snapshotTemplate, summariseCompliance, templateView, thresholdLookup, weeklyCompliance, writeBlocks,
} from "../../planning/store.js";
import { type ToolContext, ToolError, audit, defineTool } from "../context.js";
import { checkPlanned } from "../../planning/check.js";
import { resolvePrescription, writeStrength } from "../../planning/strength.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Not a valid id");
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM (24-hour)");
const weeklyTarget = z.object({
  weekStart: localDate.describe("Monday of the week."),
  phase: z.enum(["build", "recovery", "taper", "race"]),
  load: z.number().min(0).max(5000).describe("Training stress for the week."),
  hours: z.number().min(0).max(80),
  distanceM: z.number().min(0).max(1_000_000).optional().describe("Running distance for the week in metres, for running goals."),
  longRunM: z.number().min(0).max(200_000).optional().describe("The week's long run in metres, for running goals."),
});
const STRENGTH_HELP =
  "A strength workout set by set: exercises in order, each with exerciseId from search_exercises, a plain name, an optional cue (note), restSeconds, and sets (one entry per set: reps or a rep range, weightKg, durationS or distanceM, an rpe or rir target, amrap). " +
  "Adjacent exercises with the same supersetGroup letter form a superset. The user follows it in the Supabody app, set by set.";
const BLOCKS_HELP =
  "Blocks in order; each has steps and an optional repeat count, e.g. warm-up block, a main set of {repeat: 4, steps: [8 min at 95–105 % of FTP, 3 min easy]}, cool-down block. " +
  "A step ends on time (seconds), distance (metres), lap_button, open or reps, and may have targets for power, heart_rate, pace, cadence or rpe.";

/** Audit entity types this file owns; undo_change sends them to revertPlanning. */
export const PLANNING_ENTITIES: ReadonlySet<string> = new Set(["goal", "training_plan", "workout_template", "planned_workout", "planned_workout_batch", "workout_push_setting", "training_availability", "training_profile"]);

function needActivityConsent(ctx: ToolContext): void {
  if (ctx.consents.has("activity")) return;
  throw new ToolError("The user has not allowed Supabody to store \"Activities\" data, which training plans belong to, so nothing was saved. They can switch it on in Supabody under Settings → Privacy and data.");
}

const words = (id: string) => id.replaceAll("_", " ");
const sportLabel = (sport: string, subSport: string) => {
  const name = words(subSport !== "generic" ? subSport : sport);
  return name.charAt(0).toUpperCase() + name.slice(1);
};

/** One line per planned workout for write results; the full view comes from get_planned_workout. */
const brief = (view: PlannedView) => ({ id: view.id, date: view.date, name: view.name, sport: view.sport, status: view.status, planned: view.planned });

/** After planned workouts changed: re-decide matches for those days and bring the providers' calendars in step. */
export async function settle(ctx: ToolContext, dates: string[], eventIds: string[] = []): Promise<void> {
  if (dates.length) await rematchPlanned(ctx.db, ctx.userId, { dates, eventIds });
  await ctx.planning?.requestPush(ctx.userId);
}

/** Where planned workouts go besides Supabody, in words the assistant can act on. */
async function pushInfo(ctx: ToolContext) {
  const targets = (await ctx.planning?.targets(ctx.userId)) ?? [];
  return {
    sendingTo: targets.filter((target) => target.enabled).map((target) => target.provider),
    notSendingTo: targets
      .filter((target) => !target.enabled)
      .map((target) => ({
        provider: target.provider,
        reason: target.reason ?? "Sending is switched off. If the user wants planned workouts on this calendar, call push_planned_workouts with this provider and enabled: true.",
      })),
  };
}

async function ownedPlan(ctx: ToolContext, id: string) {
  const [plan] = await ctx.db.select().from(trainingPlans).where(and(eq(trainingPlans.id, id), eq(trainingPlans.userId, ctx.userId)));
  if (!plan) throw new ToolError("No plan with that id. Use list_plans to find valid ids.");
  return plan;
}

async function ownedTemplate(ctx: ToolContext, id: string) {
  const [template] = await ctx.db.select().from(workoutTemplates).where(and(eq(workoutTemplates.id, id), eq(workoutTemplates.userId, ctx.userId), eq(workoutTemplates.inLibrary, true)));
  if (!template) throw new ToolError("No workout template with that id. Use list_workout_templates to find valid ids.");
  return template;
}

async function ownedPlanned(ctx: ToolContext, id: string) {
  const [row] = await ctx.db.select().from(plannedWorkouts).where(and(eq(plannedWorkouts.id, id), eq(plannedWorkouts.userId, ctx.userId)));
  if (!row) throw new ToolError("No planned workout with that id. Use list_planned_workouts to find valid ids.");
  return row;
}

/** Snapshots of the one-off templates behind these planned workouts, which are deleted with them. */
async function privateTemplates(ctx: ToolContext, rows: PlannedRow[]): Promise<TemplateSnapshot[]> {
  const ids = [...new Set(rows.flatMap((row) => (row.templateId ? [row.templateId] : [])))];
  if (ids.length === 0) return [];
  const own = await ctx.db.select({ id: workoutTemplates.id }).from(workoutTemplates).where(and(eq(workoutTemplates.userId, ctx.userId), inArray(workoutTemplates.id, ids), eq(workoutTemplates.inLibrary, false)));
  const snapshots: TemplateSnapshot[] = [];
  for (const { id } of own) {
    const snapshot = await snapshotTemplate(ctx.db, ctx.userId, id);
    if (snapshot) snapshots.push(snapshot);
  }
  return snapshots;
}

/** Deletes planned workouts with their one-off templates and queues their removal from providers. Returns what undo needs. */
export async function removePlanned(ctx: ToolContext, rows: PlannedRow[]) {
  const templates = await privateTemplates(ctx, rows);
  const ids = rows.map((row) => row.id);
  if (ids.length) {
    await ctx.planning?.markRemoved(ctx.userId, ids);
    await ctx.db.delete(plannedWorkouts).where(and(eq(plannedWorkouts.userId, ctx.userId), inArray(plannedWorkouts.id, ids)));
    if (templates.length) await ctx.db.delete(workoutTemplates).where(and(eq(workoutTemplates.userId, ctx.userId), inArray(workoutTemplates.id, templates.map((template) => template.row.id as string))));
  }
  return { workouts: rows, templates };
}

/** Puts deleted planned workouts back exactly as they were. */
export async function restorePlanned(ctx: ToolContext, before: { workouts?: unknown[]; templates?: TemplateSnapshot[] }): Promise<string[]> {
  for (const snapshot of before.templates ?? []) await restoreTemplate(ctx.db, ctx.userId, snapshot);
  const rows = reviveRows<PlannedRow>(before.workouts ?? []);
  if (rows.length === 0) return [];
  // A plan or a matched workout may have gone since; the link is dropped rather than failing the undo.
  const plans = new Set((await ctx.db.select({ id: trainingPlans.id }).from(trainingPlans).where(eq(trainingPlans.userId, ctx.userId))).map((plan) => plan.id));
  const eventIds = rows.flatMap((row) => (row.completedEventId ? [row.completedEventId] : []));
  const present = new Set(eventIds.length ? (await ctx.db.select({ id: events.id }).from(events).where(and(eq(events.userId, ctx.userId), inArray(events.id, eventIds)))).map((event) => event.id) : []);
  await ctx.db
    .insert(plannedWorkouts)
    .values(
      rows.map((row) => ({
        ...row,
        userId: ctx.userId,
        planId: row.planId && plans.has(row.planId) ? row.planId : null,
        completedEventId: row.completedEventId && present.has(row.completedEventId) ? row.completedEventId : null,
      })),
    )
    .onConflictDoNothing();
  // Calendar entries queued for removal are wanted again.
  await ctx.db
    .update(plannedWorkoutPushes)
    .set({ state: "failed", contentHash: null, updatedAt: new Date() })
    .where(and(eq(plannedWorkoutPushes.userId, ctx.userId), inArray(plannedWorkoutPushes.plannedWorkoutId, rows.map((row) => row.id)), eq(plannedWorkoutPushes.state, "remove")));
  return rows.map((row) => row.scheduledDate);
}

export const plannedWorkoutInput = z.object({
  date: localDate.describe("Local date of the workout (YYYY-MM-DD)."),
  timeOfDay: timeOfDay.optional().describe("Local start time, HH:MM. Leave out when the time of day is open. Give it for two workouts on one day."),
  name: z.string().min(1).max(120).optional().describe("Title, e.g. \"Threshold 4 × 8 min\". Defaults to the template's name or the sport."),
  sport: z.enum(SPORTS).optional().describe("Sport. Required unless templateId or strength is given."),
  subSport: z.enum(SUB_SPORTS).optional().describe("More specific type, e.g. trail, indoor_cycling, strength_training."),
  templateId: uuid.optional().describe("A saved template to schedule (from list_workout_templates). Do not combine with blocks."),
  blocks: workoutStructureSchema.optional().describe(`Steps for this workout only. ${BLOCKS_HELP} Leave out for an unstructured workout.`),
  strength: strengthPrescriptionSchema.optional().describe(`${STRENGTH_HELP} Use it instead of blocks for strength training; sport defaults to training and subSport to strength_training.`),
  environment: z.enum(WORKOUT_ENVIRONMENTS).optional().describe("indoor or outdoor, with blocks."),
  description: z.string().min(1).max(2000).optional().describe("What to do, in words. For an unstructured workout this is the workout."),
  durationS: z.number().int().min(60).max(48 * 3600).optional().describe("Planned duration in seconds. Leave out to take it from the steps."),
  distanceM: z.number().min(0).max(1_000_000).optional().describe("Planned distance in metres."),
  load: z.number().min(0).max(1000).optional().describe("Planned training stress (100 = one hour at threshold). Leave out to estimate it from the steps."),
});
export type PlannedInput = z.infer<typeof plannedWorkoutInput>;

/** Inserts one planned workout (and its one-off template, when steps are given inline). */
export async function insertPlanned(
  ctx: ToolContext,
  input: PlannedInput,
  planId: string | null,
  by: "assistant" | "web" | "program" = "assistant",
  program?: { enrollmentId: string; session: number },
): Promise<{ id: string; templateId: string | null }> {
  let templateId: string | null = null;
  let privateTemplateId: string | null = null;
  let sport = input.sport;
  let subSport = input.subSport;
  let name = input.name;
  if (input.templateId) {
    const template = await ownedTemplate(ctx, input.templateId);
    templateId = template.id;
    sport ??= template.sport as PlannedInput["sport"];
    subSport ??= template.subSport as PlannedInput["subSport"];
    name ??= template.name;
  }
  if (input.strength) {
    sport ??= "training";
    subSport ??= "strength_training";
  }
  const finalSport = sport!;
  const finalSub = subSport ?? "generic";
  const finalName = name ?? sportLabel(finalSport, finalSub);
  const strength = input.strength ? await withLoads(ctx, input.date, resolvePrescription(input.strength)) : null;
  return ctx.db.transaction(async (tx) => {
    if (input.blocks || input.strength) {
      const [template] = await tx
        .insert(workoutTemplates)
        .values({ userId: ctx.userId, name: finalName, sport: finalSport, subSport: finalSub, environment: input.environment ?? null, inLibrary: false })
        .returning({ id: workoutTemplates.id });
      if (strength) await writeStrength(tx, template!.id, strength);
      else await writeBlocks(tx, template!.id, input.blocks!);
      templateId = template!.id;
      privateTemplateId = template!.id;
    }
    const [row] = await tx
      .insert(plannedWorkouts)
      .values({
        userId: ctx.userId,
        planId,
        templateId,
        name: finalName,
        description: input.description ?? null,
        sport: finalSport,
        subSport: finalSub,
        scheduledDate: input.date,
        timeOfDay: input.timeOfDay ?? null,
        plannedDurationS: input.durationS ?? null,
        plannedDistanceM: input.distanceM ?? null,
        plannedLoad: input.load ?? null,
        source: by,
        userModified: by === "web",
        ...(program ? { programEnrollmentId: program.enrollmentId, programSession: program.session } : {}),
      })
      .returning({ id: plannedWorkouts.id });
    return { id: row!.id, templateId: privateTemplateId };
  });
}

function checkPlannedInput(input: PlannedInput, index: number): void {
  const where = `workouts[${index}] (${input.date})`;
  if ([input.templateId, input.blocks, input.strength].filter(Boolean).length > 1) throw new ToolError(`${where}: give one of templateId, blocks or strength. To change a template's steps, use save_workout_template.`);
  if (!input.templateId && !input.strength && !input.sport) throw new ToolError(`${where}: sport is required when no templateId is given.`);
  if (!input.templateId && !input.blocks && !input.description && !input.name) throw new ToolError(`${where}: an unstructured workout needs a name or a description.`);
}

const updatePlannedShape = {
  id: uuid.describe("Planned workout id from list_planned_workouts."),
  date: localDate.optional().describe("Move to this local date."),
  timeOfDay: timeOfDay.nullable().optional(),
  name: z.string().min(1).max(120).optional(),
  description: z.string().min(1).max(2000).nullable().optional(),
  templateId: uuid.optional().describe("Use this saved template instead."),
  blocks: workoutStructureSchema.optional().describe("New steps for this workout only."),
  strength: strengthPrescriptionSchema.optional().describe(`New exercises and sets for this workout only (the whole list). ${STRENGTH_HELP}`),
  durationS: z.number().int().min(60).max(48 * 3600).nullable().optional().describe("Planned duration in seconds; null to take it from the steps."),
  distanceM: z.number().min(0).max(1_000_000).nullable().optional(),
  load: z.number().min(0).max(1000).nullable().optional().describe("Planned training stress; null to estimate it from the steps."),
  status: z.enum(["planned", "skipped"]).optional().describe("skipped = the user decided not to do it; planned = undo a skip. Completed and missed are set by Supabody."),
  statusNote: z.string().min(1).max(500).nullable().optional().describe("Why it was skipped or changed."),
  planId: uuid.nullable().optional().describe("Move into this plan; null takes it out of its plan."),
  completedActivityId: uuid.nullable().optional().describe("Activity id from list_activities to link by hand; null for automatic matching."),
  force: z.boolean().optional().describe("Allow changing a workout that is already completed. Default false."),
  expectedVersion: z.number().int().min(1).optional().describe("version from get_planned_workout or list_planned_workouts; the change is refused if the workout changed since."),
  overrideUserModified: z.boolean().optional().describe("Change a workout the user changed in the Supabody app. Only when the user asked for it."),
};
export type UpdatePlannedInput = z.infer<z.ZodObject<typeof updatePlannedShape>>;

/** A workout the user puts on an empty day in the web app: theirs from the start, undoable like the assistant's. */
export async function createPlannedByWeb(ctx: ToolContext, input: PlannedInput): Promise<string> {
  needActivityConsent(ctx);
  checkPlannedInput(input, 0);
  if (input.templateId) await ownedTemplate(ctx, input.templateId);
  const created = await insertPlanned(ctx, input, null, "web");
  await audit(ctx, {
    tool: "web: plan workout",
    entityType: "planned_workout_batch",
    entityId: randomUUID(),
    action: "create",
    before: {},
    after: { ids: [created.id], templateIds: created.templateId ? [created.templateId] : [] },
  });
  await settle(ctx, [input.date]);
  return created.id;
}

/**
 * Changes one planned workout: the work behind update_planned_workout, skip_planned_workout and
 * move_planned_workout, and behind the user's own edits in the web app (by "web"), which make the
 * workout theirs.
 */
export async function updatePlannedWorkout(ctx: ToolContext, input: UpdatePlannedInput, tool: string, by: "assistant" | "web" = "assistant") {
  const { db, userId } = ctx;
  needActivityConsent(ctx);
  const before = await ownedPlanned(ctx, input.id);
  if ([input.templateId, input.blocks, input.strength].filter(Boolean).length > 1) throw new ToolError("Give one of templateId, blocks or strength.");
  if (input.expectedVersion !== undefined && input.expectedVersion !== before.version) {
    throw new ToolError(`This planned workout changed since it was read (now version ${before.version}, not ${input.expectedVersion}), so nothing was saved. Read it again with get_planned_workout and apply the change to what it is now.`);
  }
  const shape = input.date !== undefined || input.timeOfDay !== undefined || input.templateId !== undefined || input.blocks !== undefined || input.strength !== undefined || input.durationS !== undefined || input.distanceM !== undefined || input.load !== undefined;
  if (before.status === "completed" && (shape || input.status !== undefined) && !input.force) {
    throw new ToolError("This planned workout is matched to a completed activity, so its date, content and status are protected. Change only name, description, statusNote, planId or completedActivityId, or pass force: true if the user wants it changed anyway.");
  }
  // Skipping, the note, the plan and the link stay open on a day the user set up themselves.
  const content = shape || input.name !== undefined || input.description !== undefined;
  if (by === "assistant" && before.userModified && content && !input.overrideUserModified) {
    throw new ToolError("The user changed this workout in the Supabody app, so it is theirs: it can be skipped, but not changed or moved. Pass overrideUserModified: true only if the user asked you to change it.");
  }
  if (input.planId) await ownedPlan(ctx, input.planId);
  if (input.templateId) await ownedTemplate(ctx, input.templateId);
  let linkedEventId = input.completedActivityId;
  if (input.completedActivityId) {
    const [event] = await db.select({ id: events.id, deletedAt: events.deletedAt, duplicateOf: events.duplicateOf }).from(events).where(and(eq(events.id, input.completedActivityId), eq(events.userId, userId), eq(events.category, "workout")));
    if (!event || event.deletedAt) throw new ToolError("No activity with that completedActivityId. Use list_activities to find valid ids.");
    // A copy hidden behind another source's recording of the same workout stands for that recording.
    linkedEventId = event.duplicateOf ?? event.id;
  }

  const [oldPrivate] = await privateTemplates(ctx, [before]);
  let templateId = input.templateId ?? before.templateId;
  let createdTemplateId: string | null = null;
  if (input.blocks || input.strength) {
    const strength = input.strength ? await withLoads(ctx, input.date ?? before.scheduledDate, resolvePrescription(input.strength)) : null;
    const write = async (id: string) => {
      if (strength) await writeStrength(db, id, strength);
      else {
        // Steps written by hand replace a set-by-set prescription.
        await db.update(workoutTemplates).set({ strength: null, updatedAt: new Date() }).where(eq(workoutTemplates.id, id));
        await writeBlocks(db, id, input.blocks!);
      }
    };
    if (oldPrivate) await write(oldPrivate.row.id as string);
    else {
      const [template] = await db.insert(workoutTemplates).values({ userId, name: input.name ?? before.name, sport: strength ? "training" : before.sport, subSport: strength ? "strength_training" : before.subSport, inLibrary: false }).returning({ id: workoutTemplates.id });
      await write(template!.id);
      templateId = createdTemplateId = template!.id;
    }
  }
  const link =
    linkedEventId === undefined
      ? {}
      : linkedEventId === null
        ? { completedEventId: null, matchMethod: null, status: "planned" as const }
        : { completedEventId: linkedEventId, matchMethod: "manual" as const, status: "completed" as const };
  const [after] = await db
    .update(plannedWorkouts)
    .set({
      templateId,
      ...(input.strength ? { sport: "training", subSport: "strength_training" } : {}),
      ...(input.date !== undefined ? { scheduledDate: input.date } : {}),
      ...(input.timeOfDay !== undefined ? { timeOfDay: input.timeOfDay } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.durationS !== undefined ? { plannedDurationS: input.durationS } : {}),
      ...(input.distanceM !== undefined ? { plannedDistanceM: input.distanceM } : {}),
      ...(input.load !== undefined ? { plannedLoad: input.load } : {}),
      ...(input.planId !== undefined ? { planId: input.planId } : {}),
      ...(input.statusNote !== undefined ? { statusNote: input.statusNote } : {}),
      ...(input.status !== undefined ? { status: input.status, ...(input.status === "skipped" ? { completedEventId: null, matchMethod: null } : {}) } : {}),
      ...link,
      ...(by === "web" && content ? { userModified: true } : {}),
      version: sql`${plannedWorkouts.version} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(plannedWorkouts.id, input.id))
    .returning();
  // A one-off template the workout no longer uses has no other owner.
  if (oldPrivate && templateId !== oldPrivate.row.id) await db.delete(workoutTemplates).where(eq(workoutTemplates.id, oldPrivate.row.id as string));
  const changeId = await audit(ctx, {
    tool,
    entityType: "planned_workout",
    entityId: input.id,
    action: "update",
    before: { workout: before, template: oldPrivate ?? null },
    after: { workout: after, createdTemplateId },
  });
  // With a hand-made link, the day of that activity is settled too: a planned workout that held it before gives it up.
  await settle(ctx, [...new Set([before.scheduledDate, after!.scheduledDate])], linkedEventId ? [linkedEventId] : []);
  return { saved: true, changeId, workout: brief((await getPlanned(db, userId, input.id))!) };
}

/** Weekly compliance with the plan's targets beside it, and the load actually trained in weeks that have begun. */
async function weeksWithTargets(ctx: ToolContext, weeks: ReturnType<typeof weeklyCompliance>, targets: Array<{ weekStart: string; phase: string; load: number; hours: number; distanceM?: number | undefined; longRunM?: number | undefined }> | null) {
  if (!targets?.length) return weeks;
  const first = targets[0]!.weekStart;
  const last = addDays(targets.at(-1)!.weekStart, 6);
  const rows = await ctx.db.select({ date: dailyLoad.localDate, stress: dailyLoad.trainingStress }).from(dailyLoad)
    .where(and(eq(dailyLoad.userId, ctx.userId), gte(dailyLoad.localDate, first), lte(dailyLoad.localDate, last)));
  const trained = new Map<string, number>();
  for (const row of rows) trained.set(mondayOf(row.date), (trained.get(mondayOf(row.date)) ?? 0) + row.stress);
  const ran = new Map<string, number>();
  const longest = new Map<string, number>();
  if (targets.some((target) => target.distanceM !== undefined || target.longRunM !== undefined)) {
    for (const run of await listRuns(ctx.db, ctx.userId, first, last)) {
      const week = mondayOf(run.date);
      ran.set(week, (ran.get(week) ?? 0) + (run.distanceM ?? 0));
      longest.set(week, Math.max(longest.get(week) ?? 0, run.distanceM ?? 0));
    }
  }
  const byWeek = new Map(weeks.map((week) => [week.weekStart, week]));
  const starts = [...new Set([...byWeek.keys(), ...targets.map((target) => target.weekStart)])].sort();
  return starts.map((weekStart) => {
    const target = targets.find((candidate) => candidate.weekStart === weekStart);
    const week = byWeek.get(weekStart) ?? { weekStart, workouts: 0 };
    // A week not yet begun has trained nothing; one that has begun without a load row is a rest so far.
    const begun = weekStart <= ctx.today;
    const distance = target?.distanceM !== undefined;
    const long = target?.longRunM !== undefined;
    return {
      ...week,
      ...(target ? { target: { phase: target.phase, load: target.load, hours: target.hours, ...(distance ? { distanceM: target.distanceM } : {}), ...(long ? { longRunM: target.longRunM } : {}) } } : {}),
      ...(begun
        ? { trainedLoad: Math.round(trained.get(weekStart) ?? 0), ...(distance ? { ranDistanceM: Math.round(ran.get(weekStart) ?? 0) } : {}), ...(long ? { longestRunM: Math.round(longest.get(weekStart) ?? 0) } : {}) }
        : {}),
    };
  });
}

export function registerPlanningTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "set_goal",
    title: "Set a goal",
    description:
      "Records what the user is training for: a dated event such as a race (kind \"event\": date, sport, distance, priority A/B/C, target time, and the course: surface, how hilly, total climb) or an open goal without a date (kind \"open\", e.g. \"ride 200 km a week\"). " +
      "Pass an id to change an existing goal; only the fields given change. Check list_goals first to avoid duplicates.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.optional().describe("Id of the goal to change. Leave out to create one."),
      kind: z.enum(["event", "open"]).optional().describe("event = has a date; open = no date. Default: event when a date is given."),
      name: z.string().min(1).max(160).optional().describe("E.g. \"Helsinki City Marathon\". Required for a new goal."),
      date: localDate.nullable().optional().describe("Local date of the event."),
      sport: z.enum(SPORTS).nullable().optional(),
      distanceM: z.number().positive().max(10_000_000).nullable().optional().describe("Distance in metres, e.g. 42195."),
      priority: z.enum(GOAL_PRIORITIES).nullable().optional().describe("A = main event of the season, B = important, C = training race."),
      targetTimeS: z.number().int().positive().max(30 * 86_400).nullable().optional().describe("Target finishing time in seconds."),
      courseSurface: z.enum(COURSE_SURFACES).nullable().optional().describe("What the event is run or ridden on: road, trail, track or mixed."),
      courseProfile: z.enum(COURSE_PROFILES).nullable().optional().describe("How hilly the course is: flat, rolling, hilly or mountainous."),
      elevationGainM: z.number().int().min(0).max(20_000).nullable().optional().describe("Total climb of the course in metres, when known."),
      description: z.string().min(1).max(2000).nullable().optional(),
      status: z.enum(["active", "achieved", "abandoned"]).optional(),
    },
    run: async (input) => {
      needActivityConsent(ctx);
      const fields = {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.date !== undefined ? { eventDate: input.date } : {}),
        ...(input.sport !== undefined ? { sport: input.sport } : {}),
        ...(input.distanceM !== undefined ? { distanceM: input.distanceM } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.targetTimeS !== undefined ? { targetTimeS: input.targetTimeS } : {}),
        ...(input.courseSurface !== undefined ? { courseSurface: input.courseSurface } : {}),
        ...(input.courseProfile !== undefined ? { courseProfile: input.courseProfile } : {}),
        ...(input.elevationGainM !== undefined ? { elevationGainM: input.elevationGainM } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      };
      if (input.id) {
        const [before] = await db.select().from(goals).where(and(eq(goals.id, input.id), eq(goals.userId, userId)));
        if (!before) throw new ToolError("No goal with that id. Use list_goals to find valid ids, or leave id out to create a goal.");
        const kind = input.kind ?? before.kind;
        const [after] = await db.update(goals).set({ ...fields, kind, updatedAt: new Date() }).where(eq(goals.id, input.id)).returning();
        if (after!.kind === "event" && !after!.eventDate) {
          await db.update(goals).set(before).where(eq(goals.id, input.id));
          throw new ToolError("A goal of kind \"event\" needs a date. Give a date, or set kind to \"open\".");
        }
        const changeId = await audit(ctx, { tool: "set_goal", entityType: "goal", entityId: input.id, action: "update", before, after });
        return { saved: true, changeId, goal: goalView(after!, ctx.today) };
      }
      if (!input.name) throw new ToolError("A new goal needs a name.");
      const kind = input.kind ?? (input.date ? "event" : "open");
      if (kind === "event" && !input.date) throw new ToolError("A goal of kind \"event\" needs a date. Give a date, or set kind to \"open\".");
      const [after] = await db.insert(goals).values({ userId, kind, name: input.name, ...fields }).returning();
      const changeId = await audit(ctx, { tool: "set_goal", entityType: "goal", entityId: after!.id, action: "create", after });
      return { saved: true, changeId, goal: goalView(after!, ctx.today) };
    },
  });

  defineTool(server, ctx, z, {
    name: "list_goals",
    title: "List goals",
    description:
      "Lists the user's goals: upcoming events (races and the like) with date, days away, sport, distance, priority and target time, and open goals. Soonest first. " +
      "Running goals with a distance carry an estimatedRangeS (fast and slow end) from the user's fastest efforts of the last 90 days and their weekly running: a rough guide for setting realistic paces and targets, not a prediction. estimatedTimeS is the fast end.",
    access: "read",
    input: { includePast: z.boolean().optional().describe("Also return past events and goals marked achieved or abandoned. Default false.") },
    run: async ({ includePast }) => {
      const list = await listGoals(db, userId, ctx.today, { includePast: includePast ?? false });
      const running = list.some((goal) => goal.sport === "running" && goal.distanceM);
      const bests = running ? (await raceEfforts(db, userId, ctx.today)).efforts : [];
      const weekly = running ? runningBase(await listRuns(db, userId, addDays(ctx.today, -41), ctx.today), ctx.today, 6).recent.weeklyDistanceM : 0;
      return {
        today: ctx.today,
        goals: list.map((goal) => {
          const range = goal.sport === "running" && goal.distanceM ? estimateRaceRange(goal.distanceM, bests, weekly || null) : null;
          return range
            ? { ...goal, estimatedTimeS: range.fastS, estimatedRangeS: { fast: range.fastS, slow: range.slowS }, estimate: { basedOnActivityId: range.basedOn.activityId, note: range.note } }
            : goal;
        }),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_goal",
    title: "Delete a goal",
    description: "Deletes a goal entered by mistake. For a goal that was reached or given up, use set_goal with status achieved or abandoned instead, so it stays in the history. Plans pointing at the goal are kept.",
    access: "write",
    destructive: true,
    input: { id: uuid.describe("Goal id from list_goals.") },
    run: async ({ id }) => {
      const plans = await db.select({ id: trainingPlans.id }).from(trainingPlans).where(and(eq(trainingPlans.userId, userId), eq(trainingPlans.goalId, id)));
      const [before] = await db.delete(goals).where(and(eq(goals.id, id), eq(goals.userId, userId))).returning();
      if (!before) throw new ToolError("No goal with that id. Use list_goals to find valid ids.");
      const changeId = await audit(ctx, { tool: "delete_goal", entityType: "goal", entityId: id, action: "delete", before: { ...before, planIds: plans.map((plan) => plan.id) } });
      return { deleted: true, changeId };
    },
  });

  defineTool(server, ctx, z, {
    name: "save_plan",
    title: "Save a training plan",
    description:
      "Creates a training plan, or changes one when id is given (only the fields given change). A plan groups planned workouts over a date range, usually towards a goal, and holds your own notes on it: phases, weekly pattern, rules for adjusting. " +
      "Create the plan first, then add its workouts with plan_workouts and the plan's id.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.optional().describe("Id of the plan to change. Leave out to create one."),
      name: z.string().min(1).max(160).optional().describe("Required for a new plan."),
      goalId: uuid.nullable().optional().describe("The goal this plan works towards (from list_goals)."),
      startDate: localDate.optional().describe("First day. Required for a new plan."),
      endDate: localDate.optional().describe("Last day. Required for a new plan."),
      status: z.enum(PLAN_STATUSES).optional().describe("active (default), completed or archived."),
      notes: z.string().min(1).max(8000).nullable().optional().describe("Notes for yourself in later conversations."),
      weeklyTargets: z.array(weeklyTarget).max(104).nullable().optional().describe("Load to aim for each week, usually the weeks from generate_plan_targets once the user agrees. get_plan then compares each week with them."),
    },
    run: async (input) => {
      needActivityConsent(ctx);
      if (input.weeklyTargets && new Set(input.weeklyTargets.map((week) => week.weekStart)).size !== input.weeklyTargets.length) throw new ToolError("weeklyTargets has the same week twice.");
      if (input.weeklyTargets?.some((week) => mondayOf(week.weekStart) !== week.weekStart)) throw new ToolError("Each weekStart in weeklyTargets must be a Monday.");
      if (input.goalId) {
        const [goal] = await db.select({ id: goals.id }).from(goals).where(and(eq(goals.id, input.goalId), eq(goals.userId, userId)));
        if (!goal) throw new ToolError("No goal with that goalId. Use list_goals to find valid ids.");
      }
      const before = input.id ? await ownedPlan(ctx, input.id) : null;
      const startDate = input.startDate ?? before?.startDate;
      const endDate = input.endDate ?? before?.endDate;
      const name = input.name ?? before?.name;
      if (!name || !startDate || !endDate) throw new ToolError("A new plan needs name, startDate and endDate.");
      if (startDate > endDate) throw new ToolError(`startDate (${startDate}) is after endDate (${endDate}).`);
      const fields = {
        name,
        startDate,
        endDate,
        ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.weeklyTargets !== undefined ? { weeklyTargets: input.weeklyTargets ? [...input.weeklyTargets].sort((a, b) => a.weekStart.localeCompare(b.weekStart)) : null } : {}),
      };
      if (before) {
        const [after] = await db.update(trainingPlans).set({ ...fields, updatedAt: new Date() }).where(eq(trainingPlans.id, before.id)).returning();
        const changeId = await audit(ctx, { tool: "save_plan", entityType: "training_plan", entityId: before.id, action: "update", before: { plan: before }, after: { plan: after } });
        return { saved: true, changeId, plan: planView(after!) };
      }
      const [after] = await db.insert(trainingPlans).values({ userId, ...fields }).returning();
      const changeId = await audit(ctx, { tool: "save_plan", entityType: "training_plan", entityId: after!.id, action: "create", after: { plan: after } });
      return { saved: true, changeId, plan: planView(after!) };
    },
  });

  defineTool(server, ctx, z, {
    name: "list_plans",
    title: "List training plans",
    description: "Lists the user's training plans with dates, status, goal and how many of their workouts are planned, completed, skipped and missed. Use get_plan for one plan week by week.",
    access: "read",
    input: {},
    run: async () => {
      const plans = await db.select().from(trainingPlans).where(eq(trainingPlans.userId, userId)).orderBy(trainingPlans.startDate);
      const stored = await db.select({ planId: plannedWorkouts.planId, status: plannedWorkouts.status, date: plannedWorkouts.scheduledDate }).from(plannedWorkouts).where(eq(plannedWorkouts.userId, userId));
      // A past day still stored as "planned" (the hourly job has not settled it yet) is missed.
      const rows = stored.map((row) => ({ planId: row.planId, status: row.status === "planned" && row.date < ctx.today ? "missed" : row.status }));
      return {
        today: ctx.today,
        plans: plans.map((plan) => {
          const own = rows.filter((row) => row.planId === plan.id);
          const count = (status: string) => own.filter((row) => row.status === status).length;
          return { ...planView(plan), workouts: { planned: count("planned"), completed: count("completed"), skipped: count("skipped"), missed: count("missed") } };
        }),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_plan",
    title: "Get a training plan",
    description:
      "Returns one plan with your notes, its goal and a week-by-week summary: workouts planned and done, planned and completed duration and training stress, and for plans with weekly targets the target and the load actually trained that week (every workout, planned or not). Leave id out for the current plan. " +
      "Use list_planned_workouts for the individual workouts of a week.",
    access: "read",
    input: { id: uuid.optional().describe("Plan id from list_plans. Default: the active plan covering today.") },
    run: async ({ id }) => {
      const plan = id ? planView(await ownedPlan(ctx, id)) : await currentPlan(db, userId, ctx.today);
      if (!plan) throw new ToolError("The user has no training plan yet. Create one with save_plan.");
      const items = await listPlanned(db, userId, { planId: plan.id });
      const [goal] = plan.goalId ? await db.select().from(goals).where(and(eq(goals.id, plan.goalId), eq(goals.userId, userId))) : [];
      const { weeklyTargets, ...rest } = plan;
      return { today: ctx.today, plan: rest, goal: goal ? goalView(goal, ctx.today) : null, totals: summariseCompliance(items), weeks: await weeksWithTargets(ctx, weeklyCompliance(items), weeklyTargets) };
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_plan",
    title: "Delete a training plan",
    description:
      "Deletes a plan. Its planned workouts from today on that are not done are deleted with it; completed, skipped and past workouts are kept as history without a plan. " +
      "Pass keepWorkouts: true to keep every workout. Confirm with the user first. undo_change restores the plan and its workouts.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.describe("Plan id from list_plans."),
      keepWorkouts: z.boolean().optional().describe("Keep the plan's upcoming workouts on the calendar. Default false."),
    },
    run: async ({ id, keepWorkouts }) => {
      const plan = await ownedPlan(ctx, id);
      const own = await db.select().from(plannedWorkouts).where(and(eq(plannedWorkouts.userId, userId), eq(plannedWorkouts.planId, id)));
      const doomed = keepWorkouts ? [] : own.filter((row) => row.status === "planned" && row.scheduledDate >= ctx.today);
      const removed = await removePlanned(ctx, doomed);
      const detached = own.filter((row) => !doomed.includes(row)).map((row) => row.id);
      await db.delete(trainingPlans).where(eq(trainingPlans.id, id));
      const changeId = await audit(ctx, { tool: "delete_plan", entityType: "training_plan", entityId: id, action: "delete", before: { plan, ...removed, detached } });
      await settle(ctx, []);
      return { deleted: true, changeId, workoutsDeleted: doomed.length, workoutsKeptAsHistory: detached.length };
    },
  });

  defineTool(server, ctx, z, {
    name: "save_workout_template",
    title: "Save a workout template",
    description:
      "Saves a structured workout for reuse, or replaces one when id is given. Schedule it with plan_workouts and its templateId as often as needed. " +
      `${BLOCKS_HELP} Target units: absolute (watts, bpm, metres per second for pace, rpm, RPE 1–10), percent_threshold (percent of FTP, threshold heart rate or threshold speed) or zone (number). ` +
      "Prefer percent_threshold so the workout stays right when thresholds change. Replacing a template changes every planned workout that uses it.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.optional().describe("Id of the template to replace. Leave out to create one."),
      name: z.string().min(1).max(120).describe("E.g. \"Threshold 4 × 8 min\"."),
      description: z.string().min(1).max(2000).optional().describe("Purpose and how it should feel."),
      sport: z.enum(SPORTS),
      subSport: z.enum(SUB_SPORTS).optional(),
      environment: z.enum(WORKOUT_ENVIRONMENTS).optional(),
      estimatedDurationS: z.number().int().min(60).max(48 * 3600).optional().describe("Leave out to derive it from the steps."),
      estimatedDistanceM: z.number().min(0).max(1_000_000).optional(),
      estimatedLoad: z.number().min(0).max(1000).optional().describe("Training stress (100 = one hour at threshold). Leave out to estimate it from the steps."),
      blocks: workoutStructureSchema.optional().describe(`${BLOCKS_HELP} Give blocks or strength.`),
      strength: strengthPrescriptionSchema.optional().describe(`${STRENGTH_HELP} For a strength workout the user can pick again, e.g. a favourite.`),
    },
    run: async (input) => {
      needActivityConsent(ctx);
      if (Boolean(input.blocks) === Boolean(input.strength)) throw new ToolError("Give the workout as blocks or as strength (one of the two).");
      const before = input.id ? (await ownedTemplate(ctx, input.id), await snapshotTemplate(db, userId, input.id)) : null;
      const fields = {
        name: input.name,
        description: input.description ?? null,
        sport: input.sport,
        subSport: input.subSport ?? (input.strength ? "strength_training" : "generic"),
        strength: null,
        environment: input.environment ?? null,
        estimatedDurationS: input.estimatedDurationS ?? null,
        estimatedDistanceM: input.estimatedDistanceM ?? null,
        estimatedLoad: input.estimatedLoad ?? null,
      };
      const id = await db.transaction(async (tx) => {
        const [row] = input.id
          ? await tx.update(workoutTemplates).set({ ...fields, updatedAt: new Date() }).where(eq(workoutTemplates.id, input.id)).returning({ id: workoutTemplates.id })
          : await tx.insert(workoutTemplates).values({ userId, ...fields }).returning({ id: workoutTemplates.id });
        if (input.strength) await writeStrength(tx, row!.id, resolvePrescription(input.strength));
        else await writeBlocks(tx, row!.id, input.blocks!);
        return row!.id;
      });
      const after = (await snapshotTemplate(db, userId, id))!;
      const changeId = await audit(ctx, { tool: "save_workout_template", entityType: "workout_template", entityId: id, action: before ? "update" : "create", before, after });
      // Planned workouts using the template now have new steps.
      if (before) await settle(ctx, []);
      return { saved: true, changeId, template: templateView(after.row as never, after.blocks, (await thresholdLookup(db, userId))(ctx.today), false) };
    },
  });

  defineTool(server, ctx, z, {
    name: "list_workout_templates",
    title: "List workout templates",
    description: "Lists saved workout templates with sport and estimated duration, distance and training stress. Pass id to get one template with all its steps. Reuse templates with plan_workouts instead of writing the same steps again.",
    access: "read",
    input: {
      id: uuid.optional().describe("Return only this template, with its steps."),
      sport: z.enum(SPORTS).optional().describe("Only templates of this sport."),
    },
    run: async ({ id, sport }) => {
      const rows = await db
        .select()
        .from(workoutTemplates)
        .where(and(eq(workoutTemplates.userId, userId), eq(workoutTemplates.inLibrary, true), id ? eq(workoutTemplates.id, id) : undefined, sport ? eq(workoutTemplates.sport, sport) : undefined))
        .orderBy(workoutTemplates.sport, workoutTemplates.name);
      if (id && rows.length === 0) throw new ToolError("No workout template with that id. Call list_workout_templates without id to see all.");
      const blocks = await readBlocks(db, rows.map((row) => row.id));
      const thresholds = (await thresholdLookup(db, userId))(ctx.today);
      return { templates: rows.map((row) => templateView(row, blocks.get(row.id) ?? [], thresholds, Boolean(id))) };
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_workout_template",
    title: "Delete a workout template",
    description: "Deletes a saved template that is no longer wanted. Not possible while upcoming planned workouts use it: move those to another template or delete them first. Past workouts that used it keep their name and totals but lose the steps.",
    access: "write",
    destructive: true,
    input: { id: uuid.describe("Template id from list_workout_templates.") },
    run: async ({ id }) => {
      await ownedTemplate(ctx, id);
      const users = await db.select({ id: plannedWorkouts.id, date: plannedWorkouts.scheduledDate, status: plannedWorkouts.status }).from(plannedWorkouts).where(and(eq(plannedWorkouts.userId, userId), eq(plannedWorkouts.templateId, id)));
      const upcoming = users.filter((row) => row.status === "planned" && row.date >= ctx.today);
      if (upcoming.length) throw new ToolError(`${upcoming.length} upcoming planned workout(s) use this template (first on ${upcoming.map((row) => row.date).sort()[0]}). Delete or change them first; list_planned_workouts shows them.`);
      const before = await snapshotTemplate(db, userId, id);
      await db.delete(workoutTemplates).where(eq(workoutTemplates.id, id));
      const changeId = await audit(ctx, { tool: "delete_workout_template", entityType: "workout_template", entityId: id, action: "delete", before: { ...before, usedBy: users.map((row) => row.id) } });
      return { deleted: true, changeId };
    },
  });

  defineTool(server, ctx, z, {
    name: "plan_workouts",
    title: "Plan workouts",
    description:
      "Puts one or many workouts on the user's calendar in one call, e.g. a whole week. Each is a saved template (templateId), steps written inline (blocks), or an unstructured workout (name and description, ideally with durationS and load). " +
      "With replaceDays: true the workouts already planned on the given dates are replaced, which is how to rewrite a week. " +
      "Days are protected: nothing is written on a past date or on a day that has a completed workout, and completed, skipped and missed workouts are never replaced; such days come back under protectedDays. " +
      "Pass allowProtectedDays: true, after checking with list_planned_workouts, to write on those days as well. New workouts are matched to completed activities by date and sport on their own. " +
      "Workouts on the user's rest days, or longer than they usually have that day, are saved but come back under availabilityWarnings. " +
      "Concerns about the weeks written (as from check_planned_workouts) come back under guardrails.",
    access: "write",
    destructive: true,
    input: {
      planId: uuid.optional().describe("The plan these workouts belong to (from list_plans). Leave out for workouts outside a plan."),
      workouts: z.array(plannedWorkoutInput).min(1).max(60).describe("The workouts to add."),
      replaceDays: z.boolean().optional().describe("Replace what is planned on the given dates instead of adding to it. Default false."),
      allowProtectedDays: z.boolean().optional().describe("Also write on past dates and on days that have completed workouts. Completed workouts are still kept. Default false."),
      overrideUserModified: z.boolean().optional().describe("Also write on days the user changed in the Supabody app. Only when the user asked for it. Default false."),
    },
    run: async (input) => {
      needActivityConsent(ctx);
      input.workouts.forEach(checkPlannedInput);
      if (input.planId) await ownedPlan(ctx, input.planId);
      for (const id of new Set(input.workouts.flatMap((workout) => (workout.templateId ? [workout.templateId] : [])))) await ownedTemplate(ctx, id);

      const dates = [...new Set(input.workouts.map((workout) => workout.date))].sort();
      const existing = await db.select().from(plannedWorkouts).where(and(eq(plannedWorkouts.userId, userId), inArray(plannedWorkouts.scheduledDate, dates)));
      const protectedDays = dates.flatMap((date) => {
        const done = existing.filter((row) => row.scheduledDate === date && row.status === "completed");
        const reason = date < ctx.today ? "This date is in the past." : done.length ? `A planned workout on this day is already completed (${done.map((row) => row.name).join(", ")}).` : null;
        return reason ? [{ date, reason }] : [];
      });
      // Days the user set up themselves in the app are theirs: protected apart from the rules above.
      const userDays = input.overrideUserModified
        ? []
        : dates.flatMap((date) => {
            const edited = existing.filter((row) => row.scheduledDate === date && row.userModified && row.status === "planned");
            return edited.length ? [{ date, reason: `The user changed this day in the Supabody app (${edited.map((row) => row.name).join(", ")}). Pass overrideUserModified: true only if the user asked you to change it.` }] : [];
          });
      const blocked = new Set([...(input.allowProtectedDays ? [] : protectedDays.map((day) => day.date)), ...userDays.map((day) => day.date)]);
      protectedDays.push(...userDays.filter((day) => !protectedDays.some((other) => other.date === day.date)));
      const accepted = input.workouts.filter((workout) => !blocked.has(workout.date));
      if (accepted.length === 0) {
        throw new ToolError(
          `Nothing was planned: every date is protected. ${protectedDays.filter((day) => blocked.has(day.date)).map((day) => `${day.date}: ${day.reason}`).join(" ")} Today is ${ctx.today} for the user. Pass allowProtectedDays: true to write on past or completed days anyway (completed workouts are kept either way), or overrideUserModified: true for days the user changed.`,
        );
      }

      const acceptedDates = new Set(accepted.map((workout) => workout.date));
      // Only workouts still open are replaced; what was done, skipped or missed is history.
      const replaced = input.replaceDays ? existing.filter((row) => acceptedDates.has(row.scheduledDate) && row.status === "planned") : [];
      const removed = await removePlanned(ctx, replaced);
      const created: Array<{ id: string; templateId: string | null }> = [];
      for (const workout of accepted) created.push(await insertPlanned(ctx, workout, input.planId ?? null));

      const batchId = randomUUID();
      const changeId = await audit(ctx, {
        tool: "plan_workouts",
        entityType: "planned_workout_batch",
        entityId: batchId,
        action: "create",
        before: removed,
        after: { ids: created.map((row) => row.id), templateIds: created.flatMap((row) => (row.templateId ? [row.templateId] : [])) },
      });
      await settle(ctx, [...acceptedDates]);
      const views = await listPlanned(db, userId, { ids: created.map((row) => row.id) });
      const sameDays = (await listPlanned(db, userId, { from: dates[0]!, to: dates.at(-1)! })).filter((item) => acceptedDates.has(item.date) && item.status === "planned");
      const warnings = availabilityWarnings(await readAvailability(db, userId), sameDays.map((item) => ({ date: item.date, name: item.name, durationS: item.planned.durationS })));
      // The same checks as check_planned_workouts, over the weeks just written; availability is reported above.
      const check = await checkPlanned(db, userId, ctx.today, { from: mondayOf(dates[0]!), to: addDays(mondayOf(dates.at(-1)!), 6) });
      const guardrails = check.flags.filter((flag) => flag.code !== "availability");
      return {
        saved: true,
        changeId,
        created: views.map(brief),
        ...(warnings.length ? { availabilityWarnings: warnings, availabilityNote: "These days do not fit the user's usual week (set_availability). Fine if the user agreed; otherwise move them." } : {}),
        replaced: replaced.map((row) => ({ id: row.id, date: row.scheduledDate, name: row.name })),
        ...(blocked.size ? { protectedDays: protectedDays.filter((day) => blocked.has(day.date)), note: "Workouts on protected days were not written. Pass allowProtectedDays: true for past or completed days, overrideUserModified: true for days the user changed." } : {}),
        ...(guardrails.length ? { guardrails, guardrailNote: "Concerns in the weeks written, strongest first. Adjust with update_planned_workout or tell the user why they are fine." } : {}),
        push: await pushInfo(ctx),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "update_planned_workout",
    title: "Update a planned workout",
    description:
      "Changes one planned workout; only the fields given change. Move it with date, skip it with status \"skipped\" (and statusNote for the reason) or bring it back with status \"planned\" (skip_planned_workout and move_planned_workout do the same). " +
      "Change what it is with templateId, blocks, strength or description. completedActivityId links it to a completed activity by hand when automatic matching got it wrong; null returns it to automatic matching. " +
      "A workout already matched to a completed activity can only have its name, description, note, plan or link changed unless force is true. " +
      "One the user changed in the Supabody app (userModified) can only be skipped unless overrideUserModified is true. Pass expectedVersion from get_planned_workout so a change made since is not overwritten.",
    access: "write",
    destructive: true,
    input: updatePlannedShape,
    run: (input) => updatePlannedWorkout(ctx, input, "update_planned_workout"),
  });

  defineTool(server, ctx, z, {
    name: "skip_planned_workout",
    title: "Skip a planned workout",
    description:
      "Marks a planned workout as skipped, for a day the user will miss or missed, keeping it on record (better than deleting it). Works on any planned workout that is not completed, including days the user changed in the app. " +
      "unskip: true brings a skipped workout back. Give the reason in note when the user said one.",
    access: "write",
    input: {
      id: uuid.describe("Planned workout id from list_planned_workouts."),
      note: z.string().min(1).max(500).optional().describe("Why, e.g. \"feeling ill\"."),
      unskip: z.boolean().optional().describe("Bring a skipped workout back instead. Default false."),
      expectedVersion: z.number().int().min(1).optional().describe("version from get_planned_workout or list_planned_workouts."),
    },
    run: (input) =>
      updatePlannedWorkout(ctx, { id: input.id, status: input.unskip ? "planned" : "skipped", ...(input.note !== undefined ? { statusNote: input.note } : {}), expectedVersion: input.expectedVersion }, "skip_planned_workout"),
  });

  defineTool(server, ctx, z, {
    name: "move_planned_workout",
    title: "Move a planned workout",
    description:
      "Moves a planned workout to another date (and optionally time of day), e.g. when the user swaps days. Nothing else about it changes. A workout the user changed in the app needs overrideUserModified: true, only when the user asked. " +
      "To swap two days, move each.",
    access: "write",
    input: {
      id: uuid.describe("Planned workout id from list_planned_workouts."),
      date: localDate.describe("The new local date (YYYY-MM-DD)."),
      timeOfDay: timeOfDay.nullable().optional().describe("New start time, HH:MM; null for open."),
      note: z.string().min(1).max(500).optional().describe("Why it moved, e.g. \"Moved from Monday (skipped, feeling a bit ill)\"."),
      expectedVersion: z.number().int().min(1).optional().describe("version from get_planned_workout or list_planned_workouts."),
      overrideUserModified: z.boolean().optional(),
    },
    run: (input) =>
      updatePlannedWorkout(
        ctx,
        { id: input.id, date: input.date, timeOfDay: input.timeOfDay, ...(input.note !== undefined ? { statusNote: input.note } : {}), expectedVersion: input.expectedVersion, overrideUserModified: input.overrideUserModified },
        "move_planned_workout",
      ),
  });

  defineTool(server, ctx, z, {
    name: "delete_planned_workouts",
    title: "Delete planned workouts",
    description:
      "Removes planned workouts from the calendar: the given ids, or every one in a date range (optionally of one plan). Use it for workouts that should never have been planned; for a workout the user will not do, use update_planned_workout with status \"skipped\" so the record stays. " +
      "Completed workouts are kept unless includeCompleted is true (the completed activity itself is never touched). undo_change restores what was deleted.",
    access: "write",
    destructive: true,
    input: {
      ids: z.array(uuid).min(1).max(200).optional().describe("Planned workout ids."),
      from: localDate.optional().describe("First local date of the range, with to."),
      to: localDate.optional().describe("Last local date of the range."),
      planId: uuid.optional().describe("With a range: only workouts of this plan."),
      includeCompleted: z.boolean().optional().describe("Also delete planned workouts that are completed. Default false."),
      overrideUserModified: z.boolean().optional().describe("Also delete workouts the user changed in the Supabody app. Only when the user asked for it."),
    },
    run: async (input) => {
      if (!input.ids && !(input.from && input.to)) throw new ToolError("Give ids, or both from and to.");
      if (input.from && input.to && input.from > input.to) throw new ToolError(`"from" (${input.from}) is after "to" (${input.to}).`);
      const rows = await db
        .select()
        .from(plannedWorkouts)
        .where(
          and(
            eq(plannedWorkouts.userId, userId),
            input.ids ? inArray(plannedWorkouts.id, input.ids) : and(gte(plannedWorkouts.scheduledDate, input.from!), lte(plannedWorkouts.scheduledDate, input.to!)),
            input.planId ? eq(plannedWorkouts.planId, input.planId) : undefined,
          ),
        );
      if (rows.length === 0) throw new ToolError("No planned workouts matched. Use list_planned_workouts to see what is planned.");
      const kept = input.includeCompleted ? [] : rows.filter((row) => row.status === "completed");
      const keptByUser = input.overrideUserModified ? [] : rows.filter((row) => row.userModified && !kept.includes(row));
      const doomed = rows.filter((row) => !kept.includes(row) && !keptByUser.includes(row));
      if (doomed.length === 0) {
        throw new ToolError(
          keptByUser.length
            ? "Nothing was deleted: the matching workouts are completed or were changed by the user in the Supabody app. Pass includeCompleted or overrideUserModified (only when the user asked) to delete those too."
            : "Nothing was deleted: every matching planned workout is completed. Pass includeCompleted: true if the user wants those removed from the plan too.",
        );
      }
      const removed = await removePlanned(ctx, doomed);
      const changeId = await audit(ctx, { tool: "delete_planned_workouts", entityType: "planned_workout_batch", entityId: randomUUID(), action: "delete", before: removed, after: { ids: [], templateIds: [] } });
      await settle(ctx, []);
      return {
        deleted: doomed.length,
        changeId,
        ...(kept.length ? { keptCompleted: kept.map((row) => ({ id: row.id, date: row.scheduledDate, name: row.name })) } : {}),
        ...(keptByUser.length ? { keptUserModified: keptByUser.map((row) => ({ id: row.id, date: row.scheduledDate, name: row.name })) } : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "list_planned_workouts",
    title: "List planned workouts",
    description:
      "Lists planned workouts in a date range with status (planned, completed, skipped, missed), planned duration, distance and training stress, the completed activity each was matched to and compliance (done as a percentage of planned). " +
      "Also says where workouts are sent (push). Defaults to today and the next 13 days. Use get_planned_workout for the steps.",
    access: "read",
    input: {
      from: localDate.optional().describe("First local date. Default: today."),
      to: localDate.optional().describe("Last local date. Default: 13 days after from."),
      planId: uuid.optional().describe("Only workouts of this plan."),
    },
    run: async (input) => {
      const from = input.from ?? ctx.today;
      const to = input.to ?? addDays(from, 13);
      if (from > to) throw new ToolError(`"from" (${from}) is after "to" (${to}).`);
      if (Date.parse(to) - Date.parse(from) > 400 * 86_400_000) throw new ToolError("That range is longer than 400 days. Ask for a shorter range.");
      const items = await listPlanned(db, userId, { from, to, planId: input.planId });
      return {
        today: ctx.today,
        from,
        to,
        workouts: items.map(({ push, description, statusNote, ...item }) => ({
          ...item,
          ...(description ? { description: description.length > 160 ? `${description.slice(0, 157)}…` : description } : {}),
          ...(statusNote ? { statusNote } : {}),
          ...(push.length ? { push: push.map((entry) => ({ provider: entry.provider, state: entry.state, warnings: entry.warnings.length })) } : {}),
        })),
        push: await pushInfo(ctx),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_planned_workout",
    title: "Get a planned workout",
    description:
      "Returns one planned workout in full: its steps (blocks with repeats, targets, notes), for strength workouts the exercises and sets (strength), planned totals, status, the completed activity and compliance, " +
      "who wrote it (source), whether the user changed it in the app (userModified), its version for expectedVersion, and for each service it was sent to the state and any warnings about steps that service could not represent.",
    access: "read",
    input: { id: uuid.describe("Planned workout id from list_planned_workouts.") },
    run: async ({ id }) => {
      const view = await getPlanned(db, userId, id);
      if (!view) throw new ToolError("No planned workout with that id. Use list_planned_workouts to find valid ids.");
      return view;
    },
  });

  defineTool(server, ctx, z, {
    name: "get_plan_compliance",
    title: "Get plan compliance",
    description:
      "Compares planned with done over a date range: totals and week-by-week counts of completed, skipped and missed workouts, and completed duration, distance and training stress as a percentage of planned. " +
      "Also lists the workouts that were missed, skipped or far from plan. Upcoming workouts are counted but left out of the percentages. Defaults to the last 28 days.",
    access: "read",
    input: {
      from: localDate.optional().describe("First local date. Default: 27 days before to."),
      to: localDate.optional().describe("Last local date. Default: today."),
      planId: uuid.optional().describe("Only workouts of this plan."),
    },
    run: async (input) => {
      const to = input.to ?? ctx.today;
      const from = input.from ?? addDays(to, -27);
      if (from > to) throw new ToolError(`"from" (${from}) is after "to" (${to}).`);
      const items = await listPlanned(db, userId, { from, to, planId: input.planId });
      const off = (item: PlannedView) => item.status === "completed" && [item.compliance?.durationPct, item.compliance?.loadPct].some((value) => value !== null && value !== undefined && (value < 70 || value > 130));
      return {
        from,
        to,
        totals: summariseCompliance(items),
        weeks: weeklyCompliance(items),
        notDone: items.filter((item) => item.status === "missed" || item.status === "skipped").map((item) => ({ id: item.id, date: item.date, name: item.name, status: item.status, ...(item.statusNote ? { statusNote: item.statusNote } : {}) })),
        farFromPlan: items.filter(off).map((item) => ({ id: item.id, date: item.date, name: item.name, planned: item.planned, completed: item.completed, compliance: item.compliance })),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "set_availability",
    title: "Set when the user can train",
    description:
      "Records the user's usual training week: the days they can train, roughly how long on each, the day for the long session and, if they gave one, a weekly total in hours. " +
      "Days left out are rest days. This replaces what was set before. get_overview returns it; plan_workouts warns about workouts that do not fit; generate_plan_targets keeps weekly load within it. " +
      "Ask in plain words (\"Which days can you train, and for how long?\") before building a plan, and update it when the user's week changes.",
    access: "write",
    destructive: true,
    input: {
      days: z
        .array(z.object({ day: z.enum(WEEKDAYS), maxMinutes: z.number().int().min(10).max(1440).nullable().optional().describe("Most minutes that day. Leave out when there is no particular limit.") }))
        .max(7)
        .describe("The days the user can train, e.g. [{day: \"tue\", maxMinutes: 60}, {day: \"sat\", maxMinutes: 180}]."),
      longSessionDay: z.enum(WEEKDAYS).nullable().optional().describe("Day for the longest session of the week. Must be one of the days."),
      weeklyHours: z.number().positive().max(40).nullable().optional().describe("Hours a week in all, when the user gave a total."),
      notes: z.string().min(1).max(1000).nullable().optional().describe("Anything else, e.g. \"mornings only on weekdays\"."),
    },
    run: async (input) => {
      needActivityConsent(ctx);
      if (new Set(input.days.map((day) => day.day)).size !== input.days.length) throw new ToolError("The same day is listed twice.");
      if (input.longSessionDay && !input.days.some((day) => day.day === input.longSessionDay)) throw new ToolError(`longSessionDay (${input.longSessionDay}) is not one of the days the user can train.`);
      const [before] = await db.select().from(trainingAvailability).where(eq(trainingAvailability.userId, userId));
      const row = {
        userId,
        days: input.days.map((day) => ({ day: day.day, maxMinutes: day.maxMinutes ?? null })),
        longSessionDay: input.longSessionDay ?? null,
        weeklyHours: input.weeklyHours ?? null,
        notes: input.notes ?? null,
        updatedAt: new Date(),
      };
      const [after] = await db.insert(trainingAvailability).values(row).onConflictDoUpdate({ target: trainingAvailability.userId, set: row }).returning();
      const changeId = await audit(ctx, { tool: "set_availability", entityType: "training_availability", entityId: userId, action: before ? "update" : "create", before: before ?? null, after });
      return { saved: true, changeId, availability: availabilityView(after!) };
    },
  });

  defineTool(server, ctx, z, {
    name: "set_training_profile",
    title: "Save the user's training profile",
    description:
      "Saves what the user tells you about themselves as an athlete, so any assistant can plan from it later: experience, running injury history, a race time they believe reflects their fitness now, how many days a week they want to run, and how much volume and intensity they want. " +
      "Only the fields given change; null clears one. Ask in plain words and accept \"prefer not to say\". get_running_base returns the profile, and uses currentRace for race-time estimates when it is closer to the goal distance than recent efforts. " +
      "Days, times and the long-run day go in set_availability; races and their course in set_goal; anything else in save_note.",
    access: "write",
    input: {
      experience: z.enum(TRAINING_EXPERIENCE).nullable().optional().describe("beginner: can run 5 km without stopping; intermediate: runs regularly, unstructured; advanced: runs 10 km or more regularly with some structured sessions; competitive: half marathons or more with structured training."),
      injuryHistory: z.enum(INJURY_HISTORY).nullable().optional().describe("rarely (rarely or never injured), occasional_or_past (occasional minor injuries, or one major injury fully recovered from), frequent_or_recent (frequent injuries, ongoing issues or a recent significant injury), prefer_not_to_say."),
      currentRace: z
        .object({
          distanceM: z.number().min(1000).max(100_000).describe("E.g. 5000."),
          timeS: z.number().int().min(120).max(86_400).describe("The time they could run it now, in seconds."),
          date: localDate.optional().describe("When they last ran it, if they did."),
        })
        .nullable()
        .optional()
        .describe("A race time the user believes reflects their fitness now, not an old personal best or a goal time."),
      runsPerWeek: z.number().int().min(1).max(14).nullable().optional().describe("Runs a week they want."),
      volume: z.enum(VOLUME_PREFERENCE).nullable().optional().describe("How much running they want to build up to: steady (keep it modest), moderate, ambitious (as much as they can absorb)."),
      intensity: z.enum(INTENSITY_PREFERENCE).nullable().optional().describe("How hard they want it: comfortable, balanced or challenging."),
      extras: z.array(z.enum(TRAINING_EXTRAS)).max(5).nullable().optional().describe("What else they want help with alongside running."),
      notes: z.string().min(1).max(1000).nullable().optional().describe("Anything else about how they like to train."),
    },
    run: async (input) => {
      needActivityConsent(ctx);
      const [before] = await db.select().from(trainingProfiles).where(eq(trainingProfiles.userId, userId));
      const profile: TrainingProfile = { ...(before?.profile ?? {}) };
      for (const [key, value] of Object.entries(input) as Array<[keyof TrainingProfile, unknown]>) {
        if (value === undefined) continue;
        if (value === null) delete profile[key];
        else (profile as Record<string, unknown>)[key] = value;
      }
      const row = { userId, profile, updatedAt: new Date() };
      const [after] = await db.insert(trainingProfiles).values(row).onConflictDoUpdate({ target: trainingProfiles.userId, set: row }).returning();
      const changeId = await audit(ctx, { tool: "set_training_profile", entityType: "training_profile", entityId: userId, action: before ? "update" : "create", before: before ?? null, after });
      return { saved: true, changeId, profile: after!.profile, updatedAt: after!.updatedAt.toISOString() };
    },
  });

  defineTool(server, ctx, z, {
    name: "generate_plan_targets",
    title: "Generate weekly plan targets",
    description:
      "A generic outline of training load per week up to a goal, to start from or ignore: load and rough hours per week from what the user does now, growing about 8 % in build weeks, a lighter week every fourth week and a taper into an event, within the hours available. " +
      "taperWeeks and maxGrowth change the shape. It knows nothing about the sport, so for a running plan you will usually design the weeks yourself (running distance and long run per week) and save them with save_plan. Returns the weeks and the fitness and form expected on the last day; nothing is saved.",
    access: "read",
    input: {
      goalId: uuid.optional().describe("The goal to plan towards. Default: the plan's goal, else the next A-priority event, else the next event."),
      planId: uuid.optional().describe("A plan whose dates and goal to use."),
      from: localDate.optional().describe("First day. Default: today, or the plan's start if later."),
      to: localDate.optional().describe("Last day. Default: the goal's date, else the plan's end."),
      weeklyHours: z.number().positive().max(40).optional().describe("Hours a week available. Default: from set_availability."),
      taperWeeks: z.number().int().min(0).max(2).optional().describe("Taper weeks before race week. Default: 1 for plans under ten weeks, else 2."),
      maxGrowth: z.number().min(1).max(3).optional().describe("Most the weekly load may reach, as a multiple of the first week, e.g. 1.5."),
    },
    run: async (input) => {
      const plan = input.planId ? await ownedPlan(ctx, input.planId) : null;
      const goalId = input.goalId ?? plan?.goalId ?? null;
      let goal: typeof goals.$inferSelect | null = null;
      if (goalId) {
        goal = (await db.select().from(goals).where(and(eq(goals.id, goalId), eq(goals.userId, userId))))[0] ?? null;
        if (!goal) throw new ToolError("No goal with that goalId. Use list_goals to find valid ids.");
      } else if (!input.to && !plan) {
        const upcoming = (await listGoals(db, userId, ctx.today)).filter((candidate) => candidate.date);
        const next = upcoming.find((candidate) => candidate.priority === "A") ?? upcoming[0];
        if (next) goal = (await db.select().from(goals).where(eq(goals.id, next.id)))[0] ?? null;
      }
      const from = input.from ?? (plan && plan.startDate > ctx.today ? plan.startDate : ctx.today);
      const to = input.to ?? goal?.eventDate ?? plan?.endDate;
      if (!to) throw new ToolError("Nothing to plan towards: give a goalId or planId, a \"to\" date, or set a goal with a date first (set_goal).");
      if (to < from) throw new ToolError(`The last day (${to}) is before the first (${from}).`);
      if (to > addDays(from, 7 * 104)) throw new ToolError("Targets reach at most two years ahead.");
      const availability = await readAvailability(db, userId);
      const weeklyHours = input.weeklyHours ?? availableHours(availability);
      const start = await loadAtStartOf(db, userId, from);
      const event = Boolean(goal?.eventDate && goal.eventDate === to);
      const result = planTargets({
        from,
        to,
        event,
        ctl: start.ctl,
        atl: start.atl,
        weeklyHours,
        ...(input.taperWeeks !== undefined ? { taperWeeks: input.taperWeeks } : {}),
        ...(input.maxGrowth !== undefined ? { maxGrowth: input.maxGrowth } : {}),
      });
      return {
        from,
        to,
        goal: goal ? goalView(goal, ctx.today) : null,
        weeklyHours,
        ...(weeklyHours === null ? { hoursNote: "The hours the user has are unknown; ask them and call set_availability, or the targets may not fit their week." } : {}),
        now: { fitness: Number(start.ctl.toFixed(1)), fatigue: Number(start.atl.toFixed(1)), form: Number((start.ctl - start.atl).toFixed(1)) },
        ...result,
        guide:
          `Load is training stress (an hour at threshold is 100); hours assume a mostly easy mix of about ${LOAD_PER_HOUR} an hour. Recovery weeks keep the same days with shorter sessions; ` +
          "taper weeks keep a little intensity with less volume. Move a recovery week if the user's life calls for it.",
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_projected_load",
    title: "Get projected training load",
    description:
      "Shows where training load is heading if the plan is followed: for today and each coming day the planned training stress and the resulting fitness (CTL), fatigue (ATL) and form (TSB), continued from the current values. " +
      "Days without planned workouts count as rest. Planned workouts without a known training stress are counted in unscoredWorkouts (in total and on their day) and add nothing to the curve, so give them a load; a day whose planned workouts all lack one has plannedStress null. Defaults to the next 28 days.",
    access: "read",
    input: { to: localDate.optional().describe("Last local date to project to. Default: 27 days after today. At most 180 days ahead.") },
    run: async ({ to }) => {
      const end = to ?? addDays(ctx.today, 27);
      if (end < ctx.today) throw new ToolError(`"to" (${end}) is before today (${ctx.today}). For past load use get_training_load.`);
      if (end > addDays(ctx.today, 180)) throw new ToolError("Projections reach at most 180 days ahead. Ask for an earlier date.");
      return getProjectedLoad(db, userId, ctx.today, end);
    },
  });

  defineTool(server, ctx, z, {
    name: "push_planned_workouts",
    title: "Send planned workouts to connected services",
    description:
      "Sends the planned workouts of the next 14 days to the user's connected services that take them (Intervals.icu, which passes them on to Garmin, Wahoo and other devices), and returns what was sent and any warnings about steps a service could not represent. " +
      "Sending is off until switched on: pass provider and enabled: true once the user agrees to share their plan with that service, or enabled: false to stop and remove upcoming entries there. " +
      "After that, changes are sent on their own and this tool is only needed to see warnings or to retry. Services that cannot take workouts are listed with the reason and the alternative.",
    access: "write",
    destructive: true,
    input: {
      provider: z.enum(["intervals_icu", "garmin"]).optional().describe("The service to switch on or off, with enabled."),
      enabled: z.boolean().optional().describe("Switch sending to that service on or off."),
    },
    run: async (input) => {
      if (!ctx.planning) throw new ToolError("This server cannot send workouts to other services.");
      if ((input.provider === undefined) !== (input.enabled === undefined)) throw new ToolError("Give provider and enabled together, or neither.");
      let changeId: number | undefined;
      if (input.provider !== undefined) {
        const target = (await ctx.planning.targets(userId)).find((candidate) => candidate.provider === input.provider);
        if (!target) throw new ToolError(`${input.provider} is not connected. The user can connect it in Supabody under Settings → Data sources.`);
        if (input.enabled && !target.supported) throw new ToolError(target.reason ?? "This service cannot take workouts.");
        // Switching sending on shares plan data with another service: not without the consent the plan itself needs.
        if (input.enabled) needActivityConsent(ctx);
        const previous = await ctx.planning.setEnabled(userId, input.provider, input.enabled!);
        changeId = await audit(ctx, { tool: "push_planned_workouts", entityType: "workout_push_setting", entityId: input.provider, action: "update", before: { enabled: previous }, after: { enabled: input.enabled } });
      }
      const reports = await ctx.planning.syncPushes(userId);
      const targets = await ctx.planning.targets(userId);
      return {
        ...(changeId !== undefined ? { changeId } : {}),
        services: targets.map((target) => {
          const report = reports.find((candidate) => candidate.provider === target.provider);
          return {
            provider: target.provider,
            name: target.name,
            canTakeWorkouts: target.supported,
            enabled: target.enabled,
            ...(target.reason ? { reason: target.reason } : {}),
            ...(target.supported && !target.enabled && !target.reason ? { note: "Sending is switched off. Ask the user, then call again with this provider and enabled: true." } : {}),
            ...(report && (target.enabled || report.removed || report.failed.length) ? { sent: report.pushed, unchanged: report.unchanged, removed: report.removed, failed: report.failed, warnings: report.warnings } : {}),
          };
        }),
        ...(targets.length === 0 ? { note: "No service is connected. Planned workouts stay in Supabody; a structured workout can be downloaded as a FIT file from its page in the Supabody web app." } : {}),
      };
    },
  });
}

/** Reverses one audited planning change. Called by undo_change. */
export async function revertPlanning(ctx: ToolContext, change: typeof auditLog.$inferSelect): Promise<void> {
  const { db, userId } = ctx;
  /* eslint-disable @typescript-eslint/no-explicit-any -- before/after are JSON snapshots written by the tools above */
  const before = change.before as any;
  const after = change.after as any;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const revive = <T extends { createdAt: Date; updatedAt: Date }>(row: unknown) => reviveRows<T>([row])[0]!;
  switch (change.entityType) {
    case "goal": {
      if (change.action === "create") return void (await db.delete(goals).where(and(eq(goals.id, change.entityId), eq(goals.userId, userId))));
      const { planIds, ...row } = before as { planIds?: string[] } & Record<string, unknown>;
      const goal = { ...revive<typeof goals.$inferSelect>(row), userId };
      // Only ever over the user's own row: an id that is someone else's by now is left alone.
      const restored = await db.insert(goals).values(goal).onConflictDoUpdate({ target: goals.id, set: goal, setWhere: eq(goals.userId, userId) }).returning({ id: goals.id });
      if (restored.length === 0) throw new ToolError("This change cannot be undone: the goal no longer belongs to this user.");
      if (planIds?.length) await db.update(trainingPlans).set({ goalId: goal.id }).where(and(eq(trainingPlans.userId, userId), inArray(trainingPlans.id, planIds)));
      return;
    }
    case "training_plan": {
      if (change.action === "create") return void (await db.delete(trainingPlans).where(and(eq(trainingPlans.id, change.entityId), eq(trainingPlans.userId, userId))));
      const plan = { ...revive<typeof trainingPlans.$inferSelect>(before.plan), userId };
      if (plan.goalId) {
        const [goal] = await db.select({ id: goals.id }).from(goals).where(and(eq(goals.id, plan.goalId), eq(goals.userId, userId)));
        if (!goal) plan.goalId = null;
      }
      const restored = await db.insert(trainingPlans).values(plan).onConflictDoUpdate({ target: trainingPlans.id, set: plan, setWhere: eq(trainingPlans.userId, userId) }).returning({ id: trainingPlans.id });
      if (restored.length === 0) throw new ToolError("This change cannot be undone: the plan no longer belongs to this user.");
      if (change.action === "delete") {
        const dates = await restorePlanned(ctx, before);
        if (before.detached?.length) await db.update(plannedWorkouts).set({ planId: plan.id }).where(and(eq(plannedWorkouts.userId, userId), inArray(plannedWorkouts.id, before.detached)));
        await settle(ctx, dates);
      }
      return;
    }
    case "workout_template": {
      if (change.action === "create") {
        const [used] = await db.select({ id: plannedWorkouts.id }).from(plannedWorkouts).where(and(eq(plannedWorkouts.userId, userId), eq(plannedWorkouts.templateId, change.entityId))).limit(1);
        if (used) throw new ToolError("Planned workouts use this template now, so creating it cannot be undone. Delete or change those workouts first (list_planned_workouts).");
        return void (await db.delete(workoutTemplates).where(and(eq(workoutTemplates.id, change.entityId), eq(workoutTemplates.userId, userId))));
      }
      await restoreTemplate(db, userId, before as TemplateSnapshot);
      if (before.usedBy?.length) await db.update(plannedWorkouts).set({ templateId: change.entityId }).where(and(eq(plannedWorkouts.userId, userId), inArray(plannedWorkouts.id, before.usedBy)));
      return settle(ctx, []);
    }
    case "planned_workout": {
      const row = revive<PlannedRow>(before.workout);
      const [current] = await db.select().from(plannedWorkouts).where(and(eq(plannedWorkouts.id, change.entityId), eq(plannedWorkouts.userId, userId)));
      if (!current) throw new ToolError("That planned workout has since been deleted. Undo the deletion first (list_changes).");
      if (before.template) await restoreTemplate(db, userId, before.template as TemplateSnapshot);
      const { id: _id, userId: _owner, createdAt: _created, version: _version, ...fields } = row;
      // The content goes back; the version still moves on, so an edit based on the undone state is not mistaken for current.
      await db.update(plannedWorkouts).set({ ...fields, version: current.version + 1, updatedAt: new Date() }).where(eq(plannedWorkouts.id, change.entityId));
      if (after?.createdTemplateId) await db.delete(workoutTemplates).where(and(eq(workoutTemplates.id, after.createdTemplateId), eq(workoutTemplates.userId, userId)));
      return settle(ctx, [...new Set([row.scheduledDate, current.scheduledDate])]);
    }
    case "planned_workout_batch": {
      const created: string[] = after?.ids ?? [];
      const rows = created.length ? await db.select().from(plannedWorkouts).where(and(eq(plannedWorkouts.userId, userId), inArray(plannedWorkouts.id, created))) : [];
      await removePlanned(ctx, rows);
      const dates = await restorePlanned(ctx, before ?? {});
      return settle(ctx, [...new Set([...dates, ...rows.map((row) => row.scheduledDate)])]);
    }
    case "training_availability": {
      if (!before) return void (await db.delete(trainingAvailability).where(eq(trainingAvailability.userId, userId)));
      const row = { ...before, userId, updatedAt: new Date(before.updatedAt) };
      await db.insert(trainingAvailability).values(row).onConflictDoUpdate({ target: trainingAvailability.userId, set: row });
      return;
    }
    case "training_profile": {
      if (!before) return void (await db.delete(trainingProfiles).where(eq(trainingProfiles.userId, userId)));
      const row = { userId, profile: before.profile, updatedAt: new Date(before.updatedAt) };
      await db.insert(trainingProfiles).values(row).onConflictDoUpdate({ target: trainingProfiles.userId, set: row });
      return;
    }
    case "workout_push_setting": {
      await ctx.planning?.setEnabled(userId, change.entityId, Boolean(before?.enabled));
      await ctx.planning?.requestPush(userId);
      return;
    }
    default:
      throw new ToolError("This kind of change cannot be undone automatically.");
  }
}
