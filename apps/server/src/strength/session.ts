import { randomUUID } from "node:crypto";
import {
  FEEL_OF_RATING, type SessionRating, type SessionState, type StrengthSessionView, sessionFromPrescription, sessionStateSchema,
} from "@supabody/shared";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { events, strengthExercises, strengthSessions, strengthSets, workoutDetails, workoutTemplates } from "../db/schema/index.js";
import type { CanonicalStrengthExercise } from "../ingest/canonical.js";
import { createIngestContext, writeBatch } from "../ingest/writer.js";
import { readConsents } from "../api/consents.js";
import { readProfile } from "../api/profile.js";
import { localDateInZone } from "../ingest/time.js";
import { type ToolContext, ToolError, audit } from "../mcp/context.js";
import { updatePlannedWorkout } from "../mcp/tools/planning.js";
import type { Planning } from "../planning/push.js";
import { getPlanned, strengthOf } from "../planning/store.js";
import { readBlocks } from "../planning/store.js";
import { withLoads } from "./maxes.js";

/**
 * Strength workouts done in the web app, from start to finish. Writes go through the same
 * functions and the same change log as the assistant's tools; the actor is "web".
 */

/** What the assistant tools get, for the user acting in the web app. */
export async function webContext(db: Db, userId: string, planning?: Planning): Promise<ToolContext> {
  const [profile, consents] = await Promise.all([readProfile(db, userId), readConsents(db, userId)]);
  return {
    db,
    userId,
    clientId: "web",
    scopes: new Set(["data:read", "data:write"]),
    profile,
    consents: new Set(consents.filter((consent) => consent.granted).map((consent) => consent.category)),
    today: localDateInZone(new Date(), profile.timeZone),
    planning,
  };
}

type SessionRow = typeof strengthSessions.$inferSelect;

function view(row: SessionRow): StrengthSessionView {
  return {
    id: row.id,
    plannedWorkoutId: row.plannedWorkoutId,
    name: row.name,
    startedAt: row.startedAt.toISOString(),
    status: row.status,
    version: row.version,
    state: row.state,
    activityId: row.eventId,
  };
}

/** A refusal the web app shows as it is, with the HTTP status to send. */
export class SessionError extends Error {
  constructor(
    readonly status: 404 | 409 | 422,
    readonly code: string,
    message: string,
    readonly session?: StrengthSessionView,
  ) {
    super(message);
  }
}

export async function activeSession(db: Db, userId: string): Promise<StrengthSessionView | null> {
  const [row] = await db.select().from(strengthSessions).where(and(eq(strengthSessions.userId, userId), eq(strengthSessions.status, "in_progress")));
  return row ? view(row) : null;
}

async function ownSession(db: Db, userId: string, id: string): Promise<SessionRow> {
  const [row] = await db.select().from(strengthSessions).where(and(eq(strengthSessions.id, id), eq(strengthSessions.userId, userId)));
  if (!row) throw new SessionError(404, "not_found", "That workout is not there any more.");
  return row;
}

/** Starts a workout: from a planned workout, from a saved workout, or empty. Only one runs at a time. */
export async function startSession(ctx: ToolContext, from: { plannedWorkoutId?: string | undefined; templateId?: string | undefined; name?: string | undefined }): Promise<StrengthSessionView> {
  const { db, userId } = ctx;
  if (!ctx.consents.has("activity")) throw new SessionError(422, "no_consent", "Workouts are activity data. Allow Supabody to store activities under Settings → Privacy and data first.");
  const open = await activeSession(db, userId);
  if (open) throw new SessionError(409, "session_open", "A workout is already in progress. Finish or discard it first.", open);

  let name = from.name ?? "Strength workout";
  let state: SessionState = { exercises: [] };
  if (from.plannedWorkoutId) {
    const planned = await getPlanned(db, userId, from.plannedWorkoutId);
    if (!planned) throw new SessionError(404, "not_found", "That planned workout is not there any more.");
    name = from.name ?? planned.name;
    if (planned.strength) state = sessionFromPrescription(await withLoads(ctx, ctx.today, planned.strength));
  } else if (from.templateId) {
    const [template] = await db.select().from(workoutTemplates).where(and(eq(workoutTemplates.id, from.templateId), eq(workoutTemplates.userId, userId)));
    if (!template) throw new SessionError(404, "not_found", "That saved workout is not there any more.");
    name = from.name ?? template.name;
    const strength = strengthOf(template.subSport, template, (await readBlocks(db, [template.id])).get(template.id) ?? null);
    if (strength) state = sessionFromPrescription(await withLoads(ctx, ctx.today, strength));
  }
  const [row] = await db
    .insert(strengthSessions)
    .values({ userId, plannedWorkoutId: from.plannedWorkoutId ?? null, name: name.slice(0, 120), startedAt: new Date(), state })
    .onConflictDoNothing()
    .returning();
  if (!row) {
    const other = await activeSession(db, userId);
    throw new SessionError(409, "session_open", "A workout is already in progress. Finish or discard it first.", other ?? undefined);
  }
  return view(row);
}

/** Saves the whole working state. A save based on an older version is turned away with the current one. */
export async function saveSession(db: Db, userId: string, id: string, input: { version: number; state: unknown; name?: string | undefined }): Promise<StrengthSessionView> {
  const state = sessionStateSchema.parse(input.state);
  const current = await ownSession(db, userId, id);
  if (current.status !== "in_progress") throw new SessionError(409, "not_in_progress", "This workout is already finished or discarded.", view(current));
  const [row] = await db
    .update(strengthSessions)
    .set({ state, ...(input.name ? { name: input.name.slice(0, 120) } : {}), version: sql`${strengthSessions.version} + 1`, updatedAt: new Date() })
    .where(and(eq(strengthSessions.id, id), eq(strengthSessions.version, input.version), eq(strengthSessions.status, "in_progress")))
    .returning();
  if (!row) throw new SessionError(409, "version_conflict", "This workout was changed somewhere else (another tab or device). Showing the latest.", view(await ownSession(db, userId, id)));
  return view(row);
}

export async function discardSession(db: Db, userId: string, id: string): Promise<void> {
  const current = await ownSession(db, userId, id);
  if (current.status !== "in_progress") throw new SessionError(409, "not_in_progress", "This workout is already finished or discarded.");
  await db.update(strengthSessions).set({ status: "discarded", finishedAt: new Date(), updatedAt: new Date() }).where(eq(strengthSessions.id, id));
}

/** The logged sets as an activity's exercises: only sets ticked off, only exercises with one. */
export function sessionToStrength(state: SessionState): CanonicalStrengthExercise[] {
  return state.exercises.flatMap((exercise) => {
    const done = exercise.sets.filter((set) => set.done);
    if (done.length === 0) return [];
    const bodyweight = exercise.trackingType === "bodyweight_reps";
    return [
      {
        name: exercise.name,
        canonicalExerciseId: exercise.exerciseId,
        supersetGroup: exercise.supersetGroup,
        notes: exercise.userNote,
        sets: done.map((set) => ({
          setType: set.setType,
          loadType: bodyweight ? (set.weightKg ? "weighted_bodyweight" : "bodyweight") : "external",
          reps: set.reps || null,
          weightKg: set.weightKg || null,
          durationS: set.durationS || null,
          distanceM: set.distanceM || null,
          rir: set.planned?.target?.scale === "rir" ? set.planned.target.value : null,
          rpe: set.planned?.target?.scale === "rpe" ? set.planned.target.value : null,
        })),
      },
    ];
  });
}

/**
 * Finishes a workout: it becomes an activity (like one logged by hand), linked to the planned
 * workout it came from, with how it felt and the user's notes. Undo removes the activity.
 */
export async function finishSession(ctx: ToolContext, id: string, input: { version?: number | undefined; name?: string | undefined; rating?: SessionRating | undefined; notes?: string | undefined }): Promise<{ activityId: string; changeId: number }> {
  const { db, userId } = ctx;
  const current = await ownSession(db, userId, id);
  if (current.status !== "in_progress") throw new SessionError(409, "not_in_progress", "This workout is already finished or discarded.", view(current));
  if (input.version !== undefined && input.version !== current.version) throw new SessionError(409, "version_conflict", "This workout was changed somewhere else. Showing the latest; finish again.", view(current));
  const strength = sessionToStrength(current.state);
  if (strength.length === 0) throw new SessionError(422, "nothing_logged", "No set is ticked off yet. Tick the sets you did, or discard the workout.");

  const end = new Date();
  // A workout left open overnight is cut to 4 hours rather than counted as a day of training.
  const seconds = Math.min(4 * 3600, Math.max(60, Math.round((end.getTime() - current.startedAt.getTime()) / 1000)));
  const startAt = new Date(end.getTime() - seconds * 1000);
  const name = (input.name ?? current.name).slice(0, 120);
  const ingest = await createIngestContext(db, userId, { provider: "assistant" });
  const result = await writeBatch(ingest, {
    workouts: [
      {
        externalId: randomUUID(),
        startAt,
        endAt: end,
        utcOffsetSeconds: null,
        timeZone: ctx.profile.timeZone,
        entryMethod: "manual",
        name,
        sport: "training",
        subSport: "strength_training",
        summary: { elapsedTimeS: seconds, movingTimeS: seconds },
        strength,
      },
    ],
  });
  const activityId = result.workoutIds[0]!;
  await db
    .update(workoutDetails)
    .set({ ...(input.rating ? { feel: FEEL_OF_RATING[input.rating] } : {}), ...(input.notes?.trim() ? { notes: input.notes.trim().slice(0, 2000) } : {}) })
    .where(eq(workoutDetails.eventId, activityId));
  const sets = strength.reduce((sum, exercise) => sum + exercise.sets.length, 0);
  const changeId = await audit(ctx, { tool: "web: finish workout", entityType: "activity", entityId: activityId, action: "create", after: { name, sport: "training", startAt: startAt.toISOString(), exercises: strength.length, sets } });
  await db.update(strengthSessions).set({ status: "finished", eventId: activityId, name, finishedAt: end, updatedAt: end }).where(eq(strengthSessions.id, id));
  if (current.plannedWorkoutId) {
    // Linked by hand, so the plan shows it done even when the day or the sport would not match.
    await updatePlannedWorkout(ctx, { id: current.plannedWorkoutId, completedActivityId: activityId, force: true }, "web: finish workout", "web").catch((error: unknown) => {
      if (!(error instanceof ToolError)) throw error;
    });
  }
  return { activityId, changeId };
}

// ---------------------------------------------------------------- history for the gym screen

export interface LastTime {
  date: string;
  sets: Array<{ weightKg: number | null; reps: number | null; durationS: number | null; distanceM: number | null }>;
}

/**
 * The last time each exercise was done, by exercise id or (for exercises without one) by name:
 * the date and its work sets. Keys come back as given.
 */
export async function lastTimes(db: Db, userId: string, keys: string[]): Promise<Record<string, LastTime>> {
  const wanted = [...new Set(keys.map((key) => key.trim()).filter(Boolean))].slice(0, 60);
  if (wanted.length === 0) return {};
  const lower = wanted.map((key) => key.toLowerCase());
  const rows = await db
    .select({ exerciseId: strengthExercises.id, canonical: strengthExercises.canonicalExerciseId, name: strengthExercises.name, date: events.localDate, startAt: events.startAt })
    .from(strengthExercises)
    .innerJoin(events, eq(events.id, strengthExercises.eventId))
    .where(
      and(
        eq(strengthExercises.userId, userId),
        isNull(events.deletedAt),
        isNull(events.duplicateOf),
        or(inArray(sql`lower(${strengthExercises.canonicalExerciseId})`, lower), inArray(sql`lower(${strengthExercises.name})`, lower)),
      ),
    )
    .orderBy(desc(events.startAt), strengthExercises.index)
    .limit(500);
  const found = new Map<string, { exerciseId: string; date: string }>();
  for (const row of rows) {
    for (const key of [row.canonical?.toLowerCase(), row.name.toLowerCase()]) if (key && lower.includes(key) && !found.has(key)) found.set(key, { exerciseId: row.exerciseId, date: row.date });
  }
  if (found.size === 0) return {};
  const sets = await db
    .select()
    .from(strengthSets)
    .where(inArray(strengthSets.exerciseId, [...new Set([...found.values()].map((hit) => hit.exerciseId))]))
    .orderBy(strengthSets.index);
  const out: Record<string, LastTime> = {};
  wanted.forEach((key, index) => {
    const hit = found.get(lower[index]!);
    if (!hit) return;
    const work = sets.filter((set) => set.exerciseId === hit.exerciseId && set.setType !== "warm_up");
    out[key] = { date: hit.date, sets: work.map((set) => ({ weightKg: set.weightKg, reps: set.reps, durationS: set.durationS, distanceM: set.distanceM })) };
  });
  return out;
}
