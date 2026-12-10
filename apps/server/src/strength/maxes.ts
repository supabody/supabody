import {
  DEFAULT_TRAINING_MAX_PCT, type LiftMax, type StrengthPrescription, applyLoads, loadExerciseIds, trainingMaxKg, weightStepKg, weightUnitOf,
} from "@supabody/shared";
import { and, desc, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type auditLog, lifterMaxes, plannedWorkouts, workoutTemplates } from "../db/schema/index.js";
import { addDays } from "../ingest/time.js";
import { findLibraryExercise, searchLibrary } from "../exercises/library.js";
import { type ToolContext, ToolError, audit } from "../mcp/context.js";
import { writeStrength } from "../planning/strength.js";
import { snakeCase } from "../read/exercises.js";
import { getStrengthProgress } from "../read/training.js";

/**
 * Lifter maxes: set by the assistant (update_max) or in the web app, read by planned sets that
 * give their weight as a percent of a max. A change to a max rewrites the weights of the
 * planned days still to come that use it.
 */

type MaxRow = typeof lifterMaxes.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A library id as the library spells it; else the user's own snake_case id. */
export function resolveExerciseId(id: string): { exerciseId: string; name: string | null } {
  const library = findLibraryExercise(id) ?? findLibraryExercise(id.trim().replace(/\s+/g, "_"));
  if (library) return { exerciseId: library.id, name: library.name };
  const [top] = searchLibrary(id, 1);
  if (top?.score === 1) return { exerciseId: top.exercise.id, name: top.exercise.name };
  return { exerciseId: snakeCase(id), name: null };
}

const liftMax = (row: MaxRow): LiftMax => ({ exerciseId: row.exerciseId, oneRepMaxKg: row.oneRepMaxKg, trainingMaxPct: row.trainingMaxPct });

/** The max in force on `date` for each exercise asked for (all exercises when `ids` is left out). */
export async function maxesOn(db: Db | Tx, userId: string, date: string, ids?: string[]): Promise<Map<string, LiftMax>> {
  if (ids && ids.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([lifterMaxes.exerciseId])
    .from(lifterMaxes)
    .where(and(eq(lifterMaxes.userId, userId), lte(lifterMaxes.effectiveFrom, date), ids ? inArray(lifterMaxes.exerciseId, ids) : undefined))
    .orderBy(lifterMaxes.exerciseId, desc(lifterMaxes.effectiveFrom));
  return new Map(rows.map((row) => [row.exerciseId, liftMax(row)]));
}

/** The user's weight step in kilograms. */
export function stepOf(ctx: Pick<ToolContext, "profile">): number {
  return weightStepKg(ctx.profile.weightStepKg, weightUnitOf(ctx.profile));
}

/** A prescription with the weights its loads ask for on `date`. */
export async function withLoads(ctx: Pick<ToolContext, "db" | "userId" | "profile">, date: string, exercises: StrengthPrescription): Promise<StrengthPrescription> {
  const ids = loadExerciseIds(exercises);
  if (ids.length === 0) return exercises;
  const maxes = await maxesOn(ctx.db, ctx.userId, date, ids);
  return applyLoads(exercises, (id) => maxes.get(id), stepOf(ctx));
}

/**
 * Rewrites the weights of planned strength days from today on whose loads use these exercises
 * (all loads when `ids` is left out). Days already done or skipped are left as they were.
 * Returns the ids of the days that changed.
 */
export async function refreshPlannedLoads(ctx: Pick<ToolContext, "db" | "userId" | "profile" | "today">, ids?: string[]): Promise<string[]> {
  const rows = await ctx.db
    .select({ id: plannedWorkouts.id, date: plannedWorkouts.scheduledDate, templateId: workoutTemplates.id, strength: workoutTemplates.strength })
    .from(plannedWorkouts)
    .innerJoin(workoutTemplates, eq(workoutTemplates.id, plannedWorkouts.templateId))
    .where(and(eq(plannedWorkouts.userId, ctx.userId), eq(plannedWorkouts.status, "planned"), gte(plannedWorkouts.scheduledDate, ctx.today), isNotNull(workoutTemplates.strength), eq(workoutTemplates.inLibrary, false)));
  const changed: string[] = [];
  for (const row of rows) {
    const strength = row.strength!;
    const uses = loadExerciseIds(strength);
    if (uses.length === 0 || (ids && !uses.some((id) => ids.includes(id)))) continue;
    const next = await withLoads(ctx, row.date, strength);
    if (next === strength) continue;
    await ctx.db.transaction(async (tx) => {
      await writeStrength(tx, row.templateId, next);
      await tx.update(plannedWorkouts).set({ version: sql`${plannedWorkouts.version} + 1`, updatedAt: new Date() }).where(eq(plannedWorkouts.id, row.id));
    });
    changed.push(row.id);
  }
  if (changed.length) await (ctx as Partial<ToolContext>).planning?.requestPush(ctx.userId);
  return changed;
}

export interface MaxView {
  id: string;
  exerciseId: string;
  name: string;
  oneRepMaxKg: number;
  trainingMaxPct: number;
  trainingMaxKg: number;
  effectiveFrom: string;
  source: "assistant" | "web";
  /** Best estimated one-rep max from the user's own sets over the last 180 days (Epley). */
  estimatedFromHistory: { kg: number; date: string } | null;
  history: Array<{ effectiveFrom: string; oneRepMaxKg: number; trainingMaxPct: number }>;
}

const nameOf = (exerciseId: string) => findLibraryExercise(exerciseId)?.name ?? exerciseId.replaceAll("_", " ");

/** Every exercise with a max: the one in force today, with its history and what recent sets suggest. */
export async function listMaxes(db: Db, userId: string, today: string): Promise<MaxView[]> {
  const rows = await db.select().from(lifterMaxes).where(eq(lifterMaxes.userId, userId)).orderBy(lifterMaxes.exerciseId, desc(lifterMaxes.effectiveFrom));
  const byExercise = new Map<string, MaxRow[]>();
  for (const row of rows) byExercise.set(row.exerciseId, [...(byExercise.get(row.exerciseId) ?? []), row]);
  const out: MaxView[] = [];
  for (const [exerciseId, history] of byExercise) {
    const current = history.find((row) => row.effectiveFrom <= today) ?? history.at(-1)!;
    out.push({
      id: current.id,
      exerciseId,
      name: nameOf(exerciseId),
      oneRepMaxKg: current.oneRepMaxKg,
      trainingMaxPct: current.trainingMaxPct,
      trainingMaxKg: Math.round(trainingMaxKg(current) * 10) / 10,
      effectiveFrom: current.effectiveFrom,
      source: current.source,
      estimatedFromHistory: await estimatedOneRepMax(db, userId, exerciseId, today),
      history: history.map((row) => ({ effectiveFrom: row.effectiveFrom, oneRepMaxKg: row.oneRepMaxKg, trainingMaxPct: row.trainingMaxPct })),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The best Epley estimate from the last 180 days of sets, or null. */
export async function estimatedOneRepMax(db: Db, userId: string, exerciseId: string, today: string): Promise<{ kg: number; date: string } | null> {
  const progress = await getStrengthProgress(db, userId, { exercise: exerciseId, from: addDays(today, -179), to: today });
  return progress.bestEstimatedOneRepMax ? { kg: progress.bestEstimatedOneRepMax.kg, date: progress.bestEstimatedOneRepMax.date } : null;
}

export interface SetMaxInput {
  exerciseId: string;
  oneRepMaxKg: number;
  trainingMaxPct?: number | undefined;
  effectiveFrom?: string | undefined;
}

const snapshot = (row: MaxRow) => ({ ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() });

/** Sets a max from a date (today by default) and brings the planned weights that use it up to date. */
export async function setMax(ctx: ToolContext, input: SetMaxInput, tool: string) {
  const { exerciseId, name } = resolveExerciseId(input.exerciseId);
  const effectiveFrom = input.effectiveFrom ?? ctx.today;
  if (effectiveFrom > addDays(ctx.today, 366)) throw new ToolError("effectiveFrom is more than a year ahead.");
  const [previous] = await ctx.db.select().from(lifterMaxes).where(and(eq(lifterMaxes.userId, ctx.userId), eq(lifterMaxes.exerciseId, exerciseId), eq(lifterMaxes.effectiveFrom, effectiveFrom)));
  // A training max percent not given carries over from the max before, else 90.
  const [earlier] = previous ? [previous] : await ctx.db.select().from(lifterMaxes).where(and(eq(lifterMaxes.userId, ctx.userId), eq(lifterMaxes.exerciseId, exerciseId))).orderBy(desc(lifterMaxes.effectiveFrom)).limit(1);
  const values = {
    oneRepMaxKg: Math.round(input.oneRepMaxKg * 1000) / 1000,
    trainingMaxPct: input.trainingMaxPct ?? earlier?.trainingMaxPct ?? DEFAULT_TRAINING_MAX_PCT,
    source: ctx.clientId === "web" ? ("web" as const) : ("assistant" as const),
  };
  const [row] = await ctx.db
    .insert(lifterMaxes)
    .values({ userId: ctx.userId, exerciseId, effectiveFrom, ...values })
    .onConflictDoUpdate({ target: [lifterMaxes.userId, lifterMaxes.exerciseId, lifterMaxes.effectiveFrom], set: { ...values, updatedAt: new Date() } })
    .returning();
  const changeId = await audit(ctx, { tool, entityType: "lifter_max", entityId: row!.id, action: previous ? "update" : "create", before: previous ? snapshot(previous) : null, after: snapshot(row!) });
  const updatedPlannedWorkouts = await refreshPlannedLoads(ctx, [exerciseId]);
  return {
    saved: true,
    changeId,
    max: { exerciseId, name: name ?? nameOf(exerciseId), oneRepMaxKg: row!.oneRepMaxKg, trainingMaxPct: row!.trainingMaxPct, trainingMaxKg: Math.round(trainingMaxKg(row!) * 10) / 10, effectiveFrom },
    updatedPlannedWorkouts: updatedPlannedWorkouts.length,
  };
}

/** Removes the max of an exercise in force from a date (by default every max on record for it). Planned weights stay as they are. */
export async function removeMax(ctx: ToolContext, exerciseIdInput: string, effectiveFrom: string | undefined, tool: string) {
  const { exerciseId } = resolveExerciseId(exerciseIdInput);
  const rows = await ctx.db
    .select()
    .from(lifterMaxes)
    .where(and(eq(lifterMaxes.userId, ctx.userId), eq(lifterMaxes.exerciseId, exerciseId), effectiveFrom ? eq(lifterMaxes.effectiveFrom, effectiveFrom) : undefined));
  if (rows.length === 0) throw new ToolError("No max on record for that exercise. List them with get_athlete_settings.");
  await ctx.db.delete(lifterMaxes).where(inArray(lifterMaxes.id, rows.map((row) => row.id)));
  const changeId = await audit(ctx, { tool, entityType: "lifter_max", entityId: rows[0]!.id, action: "delete", before: { rows: rows.map(snapshot) }, after: null });
  const updatedPlannedWorkouts = await refreshPlannedLoads(ctx, [exerciseId]);
  return { removed: rows.length, changeId, exerciseId, updatedPlannedWorkouts: updatedPlannedWorkouts.length };
}

/** undo_change for a max. */
export async function revertMax(ctx: ToolContext, change: typeof auditLog.$inferSelect): Promise<void> {
  /* eslint-disable @typescript-eslint/no-explicit-any -- before/after are JSON snapshots written above */
  const before = change.before as any;
  const after = change.after as any;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const revive = (row: Record<string, unknown>): MaxRow => ({ ...(row as unknown as MaxRow), userId: ctx.userId, createdAt: new Date(row.createdAt as string), updatedAt: new Date() });
  if (change.action === "create") await ctx.db.delete(lifterMaxes).where(and(eq(lifterMaxes.id, change.entityId), eq(lifterMaxes.userId, ctx.userId)));
  else if (change.action === "update") {
    const row = revive(before);
    await ctx.db.insert(lifterMaxes).values(row).onConflictDoUpdate({ target: [lifterMaxes.userId, lifterMaxes.exerciseId, lifterMaxes.effectiveFrom], set: { oneRepMaxKg: row.oneRepMaxKg, trainingMaxPct: row.trainingMaxPct, source: row.source, updatedAt: new Date() } });
  } else {
    const rows = (before.rows as Array<Record<string, unknown>>).map(revive);
    if (rows.length) await ctx.db.insert(lifterMaxes).values(rows).onConflictDoNothing();
  }
  const exerciseId = (after?.exerciseId ?? before?.exerciseId ?? before?.rows?.[0]?.exerciseId) as string | undefined;
  await refreshPlannedLoads(ctx, exerciseId ? [exerciseId] : undefined);
}
