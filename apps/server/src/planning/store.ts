import { type StrengthPrescription, type WorkoutBlock, type WorkoutStep, type WorkoutThresholds, countSets, estimateWorkout, prescriptionFromBlocks } from "@supabody/shared";
import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { readProfile } from "../api/profile.js";
import { addDays, localDateInZone } from "../ingest/time.js";
import {
  athleteSettings, events, goals, plannedWorkoutPushes, plannedWorkouts, trainingPlans, workoutDetails, workoutTemplateBlocks, workoutTemplateSteps,
  workoutTemplates,
} from "../db/schema/index.js";

export type TemplateRow = typeof workoutTemplates.$inferSelect;
export type PlannedRow = typeof plannedWorkouts.$inferSelect;
export type GoalRow = typeof goals.$inferSelect;
export type PlanRow = typeof trainingPlans.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbOrTx = Db | Tx;

/** Blocks and steps of the given templates, in order. */
export async function readBlocks(db: DbOrTx, templateIds: string[]): Promise<Map<string, WorkoutBlock[]>> {
  const result = new Map<string, WorkoutBlock[]>();
  if (templateIds.length === 0) return result;
  const blocks = await db.select().from(workoutTemplateBlocks).where(inArray(workoutTemplateBlocks.templateId, templateIds)).orderBy(asc(workoutTemplateBlocks.index));
  const steps = blocks.length
    ? await db.select().from(workoutTemplateSteps).where(inArray(workoutTemplateSteps.blockId, blocks.map((block) => block.id))).orderBy(asc(workoutTemplateSteps.index))
    : [];
  const byBlock = new Map<string, WorkoutStep[]>();
  for (const row of steps) {
    const step: WorkoutStep = {
      ...(row.name ? { name: row.name } : {}),
      intensity: row.intensity,
      endType: row.endType,
      ...(row.endValue !== null ? { endValue: row.endValue } : {}),
      ...(row.estimatedSeconds !== null ? { estimatedSeconds: row.estimatedSeconds } : {}),
      ...(row.targets.length ? { targets: row.targets } : {}),
      ...(row.notes ? { notes: row.notes } : {}),
      ...(row.swim ? { swim: row.swim } : {}),
      ...(row.strength ? { strength: row.strength } : {}),
    };
    byBlock.set(row.blockId, [...(byBlock.get(row.blockId) ?? []), step]);
  }
  for (const block of blocks) {
    const list = result.get(block.templateId) ?? [];
    list.push({ ...(block.name ? { name: block.name } : {}), repeat: block.repeatCount, steps: byBlock.get(block.id) ?? [] });
    result.set(block.templateId, list);
  }
  return result;
}

export async function writeBlocks(tx: DbOrTx, templateId: string, blocks: WorkoutBlock[]): Promise<void> {
  await tx.delete(workoutTemplateBlocks).where(eq(workoutTemplateBlocks.templateId, templateId));
  for (const [index, block] of blocks.entries()) {
    const [row] = await tx.insert(workoutTemplateBlocks).values({ templateId, index, name: block.name ?? null, repeatCount: block.repeat ?? 1 }).returning({ id: workoutTemplateBlocks.id });
    await tx.insert(workoutTemplateSteps).values(
      block.steps.map((step, stepIndex) => ({
        blockId: row!.id,
        index: stepIndex,
        name: step.name ?? null,
        intensity: step.intensity ?? "active",
        endType: step.endType,
        endValue: step.endValue ?? null,
        estimatedSeconds: step.estimatedSeconds ?? null,
        targets: step.targets ?? [],
        notes: step.notes ?? null,
        swim: step.swim ?? null,
        strength: step.strength ?? null,
      })),
    );
  }
}

/** A template with its steps as plain JSON, for audit snapshots; `restoreTemplate` puts it back. */
export interface TemplateSnapshot {
  row: Record<string, unknown>;
  blocks: WorkoutBlock[];
}

export async function snapshotTemplate(db: DbOrTx, userId: string, id: string): Promise<TemplateSnapshot | null> {
  const [row] = await db.select().from(workoutTemplates).where(and(eq(workoutTemplates.id, id), eq(workoutTemplates.userId, userId)));
  if (!row) return null;
  return { row: { ...row }, blocks: (await readBlocks(db, [id])).get(id) ?? [] };
}

const asDate = (value: unknown) => new Date(String(value));

export async function restoreTemplate(db: Db, userId: string, snapshot: TemplateSnapshot): Promise<void> {
  const row = { ...(snapshot.row as TemplateRow), userId, createdAt: asDate(snapshot.row.createdAt), updatedAt: new Date() };
  await db.transaction(async (tx) => {
    // Only ever over the user's own row; the steps are not touched either when the id is someone else's.
    const restored = await tx.insert(workoutTemplates).values(row).onConflictDoUpdate({ target: workoutTemplates.id, set: row, setWhere: eq(workoutTemplates.userId, userId) }).returning({ id: workoutTemplates.id });
    if (restored.length === 0) return;
    await writeBlocks(tx, row.id, snapshot.blocks);
  });
}

/** Planned-workout rows from an audit snapshot, with their timestamps turned back into dates. */
export function reviveRows<T extends { createdAt: Date; updatedAt: Date }>(rows: unknown[]): T[] {
  return (rows as Array<Record<string, unknown>>).map((row) => ({ ...row, createdAt: asDate(row.createdAt), updatedAt: asDate(row.updatedAt) }) as unknown as T);
}

/** Thresholds in force on a date, for turning targets into estimates. */
export async function thresholdLookup(db: DbOrTx, userId: string): Promise<(localDate: string) => WorkoutThresholds> {
  const rows = await db.select().from(athleteSettings).where(eq(athleteSettings.userId, userId)).orderBy(athleteSettings.effectiveFrom);
  return (localDate) => {
    const row = rows.findLast((candidate) => candidate.effectiveFrom <= localDate) ?? rows[0];
    return { ftpW: row?.ftpW ?? null, thresholdHrBpm: row?.thresholdHrBpm ?? null, thresholdPaceMps: row?.thresholdPaceMps ?? null };
  };
}

export interface PlannedTotals {
  durationS: number | null;
  distanceM: number | null;
  load: number | null;
}

/** Planned totals: what the assistant gave for the day, else the template's own, else derived from the steps. */
export function resolveTotals(planned: Pick<PlannedRow, "plannedDurationS" | "plannedDistanceM" | "plannedLoad">, template: TemplateRow | null, blocks: WorkoutBlock[] | null, thresholds: WorkoutThresholds): PlannedTotals {
  const derived = blocks?.length ? estimateWorkout(blocks, thresholds) : { durationS: null, distanceM: null, load: null };
  return {
    durationS: planned.plannedDurationS ?? template?.estimatedDurationS ?? derived.durationS,
    distanceM: planned.plannedDistanceM ?? template?.estimatedDistanceM ?? derived.distanceM,
    load: planned.plannedLoad ?? template?.estimatedLoad ?? derived.load,
  };
}

const pct = (done: number | null, planned: number | null) => (done === null || planned === null || planned <= 0 ? null : Math.round((done / planned) * 100));

/** Done as a percentage of planned, per measure; null where either side is unknown. */
export function compliance(planned: PlannedTotals, done: PlannedTotals) {
  return { durationPct: pct(done.durationS, planned.durationS), distancePct: pct(done.distanceM, planned.distanceM), loadPct: pct(done.load, planned.load) };
}

export interface PlannedFilter {
  from?: string | undefined;
  to?: string | undefined;
  planId?: string | undefined;
  ids?: string[] | undefined;
}

/** Planned workouts with resolved totals, the completed workout each was matched to, compliance and push status. */
export async function listPlanned(db: Db, userId: string, filter: PlannedFilter, options: { withSteps?: boolean } = {}) {
  if (filter.ids && filter.ids.length === 0) return [];
  const rows = await db
    .select({ planned: plannedWorkouts, template: workoutTemplates, event: events, details: workoutDetails })
    .from(plannedWorkouts)
    .leftJoin(workoutTemplates, eq(workoutTemplates.id, plannedWorkouts.templateId))
    .leftJoin(events, eq(events.id, plannedWorkouts.completedEventId))
    .leftJoin(workoutDetails, eq(workoutDetails.eventId, plannedWorkouts.completedEventId))
    .where(
      and(
        eq(plannedWorkouts.userId, userId),
        filter.from ? gte(plannedWorkouts.scheduledDate, filter.from) : undefined,
        filter.to ? lte(plannedWorkouts.scheduledDate, filter.to) : undefined,
        filter.planId ? eq(plannedWorkouts.planId, filter.planId) : undefined,
        filter.ids ? inArray(plannedWorkouts.id, filter.ids) : undefined,
      ),
    )
    .orderBy(asc(plannedWorkouts.scheduledDate), sql`${plannedWorkouts.timeOfDay} asc nulls last`, asc(plannedWorkouts.createdAt));
  if (rows.length === 0) return [];
  const blocks = await readBlocks(db, [...new Set(rows.flatMap((row) => (row.template ? [row.template.id] : [])))]);
  const thresholds = await thresholdLookup(db, userId);
  const pushes = await db.select().from(plannedWorkoutPushes).where(and(eq(plannedWorkoutPushes.userId, userId), inArray(plannedWorkoutPushes.plannedWorkoutId, rows.map((row) => row.planned.id))));
  // The stored status turns to "missed" when the hourly job next runs; a read in between must not show a past day as still to come.
  const today = localDateInZone(new Date(), (await readProfile(db, userId)).timeZone);

  return rows.map(({ planned, template, event, details }) => {
    const steps = template ? (blocks.get(template.id) ?? null) : null;
    const strength = strengthOf(planned.subSport, template, steps);
    const totals = resolveTotals(planned, template, steps, thresholds(planned.scheduledDate));
    const done = event && details ? { durationS: details.movingTimeS ?? details.elapsedTimeS, distanceM: details.distanceM, load: details.trainingStress } : null;
    return {
      id: planned.id,
      date: planned.scheduledDate,
      timeOfDay: planned.timeOfDay,
      name: planned.name,
      sport: planned.sport,
      subSport: planned.subSport,
      status: planned.status === "planned" && planned.scheduledDate < today ? ("missed" as const) : planned.status,
      statusNote: planned.statusNote,
      planId: planned.planId,
      templateId: template?.inLibrary ? template.id : null,
      structured: Boolean(steps?.length),
      description: planned.description,
      ...(strength ? { exerciseCount: strength.length, setCount: countSets(strength) } : {}),
      source: planned.source,
      userModified: planned.userModified,
      version: planned.version,
      planned: totals,
      completed:
        event && done
          ? {
              activityId: event.id,
              date: event.localDate,
              name: event.name,
              durationS: done.durationS === null ? null : Math.round(done.durationS),
              distanceM: done.distanceM === null ? null : Math.round(done.distanceM),
              load: done.load === null ? null : Number(done.load.toFixed(1)),
              matchedBy: planned.matchMethod,
            }
          : null,
      compliance: done ? compliance(totals, done) : null,
      push: pushes
        .filter((push) => push.plannedWorkoutId === planned.id && push.state !== "remove")
        .map((push) => ({ provider: push.provider, state: push.state, pushedAt: push.pushedAt?.toISOString() ?? null, warnings: push.warnings, error: push.error })),
      ...(options.withSteps ? { environment: template?.environment ?? null, blocks: steps, strength } : {}),
    };
  });
}
/** The set-by-set prescription of a strength workout: as saved, or read from older reps steps. Null for other workouts. */
export function strengthOf(subSport: string, template: TemplateRow | null, steps: WorkoutBlock[] | null): StrengthPrescription | null {
  if (template?.strength) return template.strength;
  return subSport === "strength_training" && steps?.length ? prescriptionFromBlocks(steps) : null;
}

export type PlannedView = Awaited<ReturnType<typeof listPlanned>>[number];

export async function getPlanned(db: Db, userId: string, id: string) {
  const [view] = await listPlanned(db, userId, { ids: [id] }, { withSteps: true });
  return view ?? null;
}

/** Sums of planned and done per day and for the whole range, counting only what is known. */
export function summariseCompliance(items: PlannedView[]) {
  const count = (status: PlannedView["status"]) => items.filter((item) => item.status === status).length;
  const counts = { planned: items.length, completed: count("completed"), skipped: count("skipped"), missed: count("missed"), upcoming: count("planned") };
  // Upcoming workouts are left out of the sums, so the percentages compare like with like.
  const due = items.filter((item) => item.status !== "planned");
  const done = due.filter((item) => item.completed);
  const measure = (key: "durationS" | "distanceM" | "load") => {
    const plannedValues = due.flatMap((item) => item.planned[key] ?? []);
    const doneValues = done.flatMap((item) => item.completed![key] ?? []);
    // The percentage rests only on workouts where both sides are known. A skipped or missed workout did nothing,
    // which is a known zero; a completed one without the measure, or a plan without a figure, is unknown and left out.
    let pairPlanned = 0;
    let pairDone = 0;
    for (const item of due) {
      const planned = item.planned[key];
      const completed = item.completed ? item.completed[key] : 0;
      if (planned === null || completed === null) continue;
      pairPlanned += planned;
      pairDone += completed;
    }
    return {
      // Null when there was something due (or done) but none of it has a figure: unknown, not zero.
      planned: due.length > 0 && plannedValues.length === 0 ? null : Math.round(plannedValues.reduce((sum, value) => sum + value, 0)),
      done: done.length > 0 && doneValues.length === 0 ? null : Math.round(doneValues.reduce((sum, value) => sum + value, 0)),
      // No percentage at all when work was done but none of it was measured: missed workouts alone would make it read as 0 %.
      pct: done.length > 0 && doneValues.length === 0 ? null : pct(pairDone, pairPlanned || null),
    };
  };
  const duration = measure("durationS");
  const distance = measure("distanceM");
  const load = measure("load");
  return {
    ...counts,
    plannedDurationS: duration.planned,
    doneDurationS: duration.done,
    plannedLoad: load.planned,
    doneLoad: load.done,
    plannedDistanceM: distance.planned,
    doneDistanceM: distance.done,
    completedPct: due.length ? Math.round((counts.completed / due.length) * 100) : null,
    durationPct: duration.pct,
    loadPct: load.pct,
    distancePct: distance.pct,
  };
}

/** Planned versus done per calendar week (Monday to Sunday). */
export function weeklyCompliance(items: PlannedView[]) {
  const mondayOf = (date: string) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
  const weeks = new Map<string, PlannedView[]>();
  for (const item of items) weeks.set(mondayOf(item.date), [...(weeks.get(mondayOf(item.date)) ?? []), item]);
  const sum = (values: Array<number | null | undefined>) => Math.round(values.reduce<number>((total, value) => total + (value ?? 0), 0));
  // Null when none of the week's workouts has a planned figure: unknown, not zero.
  const sumKnown = (values: Array<number | null>) => (values.every((value) => value === null) ? null : sum(values));
  return [...weeks.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([weekStart, list]) => ({
      weekStart,
      workouts: list.length,
      completed: list.filter((item) => item.status === "completed").length,
      skipped: list.filter((item) => item.status === "skipped").length,
      missed: list.filter((item) => item.status === "missed").length,
      plannedDurationS: sumKnown(list.map((item) => item.planned.durationS)),
      doneDurationS: sum(list.map((item) => item.completed?.durationS)),
      plannedLoad: sumKnown(list.map((item) => item.planned.load)),
      // Null when work was done but none of it has a measured load.
      doneLoad: list.some((item) => item.completed) && list.every((item) => !item.completed || item.completed.load === null) ? null : sum(list.map((item) => item.completed?.load)),
    }));
}

export function goalView(goal: GoalRow, today: string) {
  return {
    id: goal.id,
    kind: goal.kind,
    name: goal.name,
    date: goal.eventDate,
    daysAway: goal.eventDate ? Math.round((Date.parse(`${goal.eventDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000) : null,
    sport: goal.sport,
    distanceM: goal.distanceM,
    priority: goal.priority,
    targetTimeS: goal.targetTimeS,
    course: goal.courseSurface || goal.courseProfile || goal.elevationGainM !== null ? { surface: goal.courseSurface, profile: goal.courseProfile, elevationGainM: goal.elevationGainM } : null,
    description: goal.description,
    status: goal.status,
  };
}

export async function listGoals(db: Db, userId: string, today: string, options: { includePast?: boolean } = {}) {
  const rows = await db.select().from(goals).where(eq(goals.userId, userId)).orderBy(sql`${goals.eventDate} asc nulls last`, asc(goals.createdAt));
  return rows.filter((goal) => options.includePast || (goal.status === "active" && (goal.eventDate === null || goal.eventDate >= today))).map((goal) => goalView(goal, today));
}

export function planView(plan: PlanRow) {
  return { id: plan.id, name: plan.name, goalId: plan.goalId, startDate: plan.startDate, endDate: plan.endDate, status: plan.status, notes: plan.notes, weeklyTargets: plan.weeklyTargets };
}

export async function listPlans(db: Db, userId: string) {
  const rows = await db.select().from(trainingPlans).where(eq(trainingPlans.userId, userId)).orderBy(asc(trainingPlans.startDate));
  return rows.map(planView);
}

/** The active plan covering today, else the next active one to start, else the most recent. */
export async function currentPlan(db: Db, userId: string, today: string) {
  const plans = await listPlans(db, userId);
  const active = plans.filter((plan) => plan.status === "active");
  return active.find((plan) => plan.startDate <= today && plan.endDate >= today) ?? active.find((plan) => plan.startDate > today) ?? active.at(-1) ?? plans.at(-1) ?? null;
}

export function templateView(template: TemplateRow, blocks: WorkoutBlock[], thresholds: WorkoutThresholds, withSteps: boolean) {
  const derived = estimateWorkout(blocks, thresholds);
  return {
    id: template.id,
    name: template.name,
    description: template.description,
    sport: template.sport,
    subSport: template.subSport,
    environment: template.environment,
    estimated: {
      durationS: template.estimatedDurationS ?? derived.durationS,
      distanceM: template.estimatedDistanceM ?? derived.distanceM,
      load: template.estimatedLoad ?? derived.load,
    },
    ...(withSteps ? { blocks, ...(template.strength ? { strength: template.strength } : {}) } : { stepCount: blocks.reduce((sum, block) => sum + block.steps.length, 0) }),
    ...(template.strength ? { exerciseCount: template.strength.length, setCount: countSets(template.strength) } : {}),
  };
}
