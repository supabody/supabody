import { SESSION_RATINGS, sessionStateSchema, strengthPrescriptionSchema } from "@supabody/shared";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { plannedWorkouts, strengthSessions } from "../db/schema/index.js";
import { ToolError } from "../mcp/context.js";
import { createPlannedByWeb, updatePlannedWorkout } from "../mcp/tools/planning.js";
import type { Planning } from "../planning/push.js";
import { exerciseSummary, getExercise, recentExercises, searchExercises } from "../read/exercises.js";
import { listFavourites, removeFavourite, saveFavourite } from "../strength/favourites.js";
import { SessionError, activeSession, discardSession, finishSession, lastTimes, saveSession, startSession, webContext } from "../strength/session.js";
import { type AppEnv, parseBody } from "./context.js";

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const STRENGTH_SUB = "strength_training";

/**
 * Strength training from the web app: workouts in progress, the user's own changes to planned
 * strength days (edit, skip, move, add), saved workouts and the exercise library. Every change goes
 * through the same functions as the assistant's tools and is recorded with the actor "web", so
 * undo_change can take it back. Endurance plans stay assistant-only.
 */
export function strengthRoutes(db: Db, planning?: Planning) {
  const ctxOf = (userId: string) => webContext(db, userId, planning);

  const app = new Hono<AppEnv>();
  app.onError((error, c) => {
    if (error instanceof SessionError) return c.json({ error: error.code, message: error.message, ...(error.session ? { session: error.session } : {}) }, error.status);
    if (error instanceof ToolError) return c.json({ error: "refused", message: error.message }, 422);
    if (error instanceof z.ZodError) return c.json({ error: "invalid_body", message: "That workout could not be read." }, 400);
    throw error;
  });

  /** A planned strength workout of this user, or a refusal the app can show. */
  const ownStrengthDay = async (userId: string, id: string, expectedVersion: number) => {
    const [row] = await db.select().from(plannedWorkouts).where(and(eq(plannedWorkouts.id, id), eq(plannedWorkouts.userId, userId)));
    if (!row) throw new SessionError(404, "not_found", "That planned workout is not there any more.");
    if (row.subSport !== STRENGTH_SUB) throw new SessionError(422, "not_strength", "Only strength workouts can be changed here. Ask your assistant to change this one.");
    if (row.version !== expectedVersion) throw new SessionError(409, "version_conflict", "This workout changed since you opened it (perhaps your assistant changed it). Reload to see it as it is now.");
    return row;
  };

  // ------------------------------------------------------------ sessions
  app.get("/session", async (c) => c.json({ session: await activeSession(db, c.get("user").id) }));

  app.post("/sessions", async (c) => {
    const body = await parseBody(c, z.object({ plannedWorkoutId: uuid.optional(), templateId: uuid.optional(), name: z.string().min(1).max(120).optional() }));
    if (!body.ok) return body.response;
    return c.json({ session: await startSession(await ctxOf(c.get("user").id), body.data) }, 201);
  });

  app.get("/sessions/:id", async (c) => {
    const userId = c.get("user").id;
    if (!uuid.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
    const [row] = await db.select().from(strengthSessions).where(and(eq(strengthSessions.id, c.req.param("id")), eq(strengthSessions.userId, userId)));
    if (!row) return c.json({ error: "not_found" }, 404);
    return c.json({
      session: { id: row.id, plannedWorkoutId: row.plannedWorkoutId, name: row.name, startedAt: row.startedAt.toISOString(), status: row.status, version: row.version, state: row.state, activityId: row.eventId },
    });
  });

  app.put("/sessions/:id", async (c) => {
    const body = await parseBody(c, z.object({ version: z.number().int().min(1), state: sessionStateSchema, name: z.string().min(1).max(120).optional() }));
    if (!body.ok) return body.response;
    return c.json({ session: await saveSession(db, c.get("user").id, c.req.param("id"), body.data) });
  });

  app.post("/sessions/:id/finish", async (c) => {
    const body = await parseBody(c, z.object({ version: z.number().int().min(1).optional(), name: z.string().min(1).max(120).optional(), rating: z.enum(SESSION_RATINGS).optional(), notes: z.string().max(2000).optional() }));
    if (!body.ok) return body.response;
    return c.json(await finishSession(await ctxOf(c.get("user").id), c.req.param("id"), body.data));
  });

  app.post("/sessions/:id/discard", async (c) => {
    await discardSession(db, c.get("user").id, c.req.param("id"));
    return c.json({ discarded: true });
  });

  // ------------------------------------------------------------ planned strength days
  app.put("/plan/workouts/:id", async (c) => {
    const body = await parseBody(c, z.object({ expectedVersion: z.number().int().min(1), name: z.string().min(1).max(120).optional(), description: z.string().max(2000).nullable().optional(), strength: strengthPrescriptionSchema }));
    if (!body.ok) return body.response;
    const userId = c.get("user").id;
    const id = c.req.param("id");
    await ownStrengthDay(userId, id, body.data.expectedVersion);
    const { description, ...rest } = body.data;
    const result = await updatePlannedWorkout(await ctxOf(userId), { id, ...rest, ...(description !== undefined ? { description: description?.trim() ? description : null } : {}) }, "web: edit planned workout", "web");
    return c.json(result);
  });

  app.post("/plan/workouts/:id/skip", async (c) => {
    const body = await parseBody(c, z.object({ expectedVersion: z.number().int().min(1), unskip: z.boolean().optional(), note: z.string().min(1).max(500).optional() }));
    if (!body.ok) return body.response;
    const userId = c.get("user").id;
    const id = c.req.param("id");
    await ownStrengthDay(userId, id, body.data.expectedVersion);
    const input = { id, expectedVersion: body.data.expectedVersion, status: body.data.unskip ? ("planned" as const) : ("skipped" as const), ...(body.data.note ? { statusNote: body.data.note } : body.data.unskip ? { statusNote: null } : {}) };
    return c.json(await updatePlannedWorkout(await ctxOf(userId), input, body.data.unskip ? "web: unskip planned workout" : "web: skip planned workout", "web"));
  });

  app.post("/plan/workouts/:id/move", async (c) => {
    const body = await parseBody(c, z.object({ expectedVersion: z.number().int().min(1), date }));
    if (!body.ok) return body.response;
    const userId = c.get("user").id;
    const id = c.req.param("id");
    await ownStrengthDay(userId, id, body.data.expectedVersion);
    return c.json(await updatePlannedWorkout(await ctxOf(userId), { id, date: body.data.date, expectedVersion: body.data.expectedVersion }, "web: move planned workout", "web"));
  });

  app.post("/plan/workouts", async (c) => {
    const body = await parseBody(
      c,
      z.object({ date, name: z.string().min(1).max(120).optional(), description: z.string().min(1).max(2000).optional(), strength: strengthPrescriptionSchema.optional(), templateId: uuid.optional() }).refine((input) => Boolean(input.strength) !== Boolean(input.templateId), "Give strength or templateId."),
    );
    if (!body.ok) return body.response;
    const id = await createPlannedByWeb(await ctxOf(c.get("user").id), { ...body.data, sport: "training", subSport: STRENGTH_SUB });
    return c.json({ id }, 201);
  });

  // ------------------------------------------------------------ saved workouts
  app.get("/favourites", async (c) => c.json({ favourites: await listFavourites(await ctxOf(c.get("user").id)) }));
  app.post("/favourites", async (c) => {
    const body = await parseBody(c, z.object({ name: z.string().min(1).max(120), description: z.string().max(2000).nullable().optional(), strength: strengthPrescriptionSchema }));
    if (!body.ok) return body.response;
    return c.json(await saveFavourite(await ctxOf(c.get("user").id), body.data), 201);
  });
  app.delete("/favourites/:id", async (c) => {
    if (!uuid.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
    return c.json(await removeFavourite(await ctxOf(c.get("user").id), c.req.param("id")));
  });

  // ------------------------------------------------------------ exercise library
  app.get("/exercises", async (c) => {
    const ctx = await ctxOf(c.get("user").id);
    const q = (c.req.query("q") ?? "").trim().slice(0, 80);
    if (!q) {
      const recent = (await recentExercises(db, ctx.userId, ctx.today)).slice(0, 20);
      return c.json({ query: "", recent: true, results: recent.map((exercise) => ({ ...(exercise.library ? exerciseSummary(exercise.library) : { exerciseId: exercise.exerciseId }), name: exercise.name, source: "recent", lastDate: exercise.lastDate, sessions: exercise.sessions })) });
    }
    const [result] = await searchExercises(db, ctx.userId, ctx.today, [q], 25);
    return c.json({ ...result, recent: false });
  });
  app.get("/exercises/:id", async (c) => {
    const ctx = await ctxOf(c.get("user").id);
    const exercise = await getExercise(db, ctx.userId, ctx.today, decodeURIComponent(c.req.param("id")).slice(0, 120));
    return exercise.found ? c.json(exercise) : c.json({ error: "not_found" }, 404);
  });
  app.post("/exercises/last", async (c) => {
    const body = await parseBody(c, z.object({ keys: z.array(z.string().min(1).max(120)).max(60) }));
    if (!body.ok) return body.response;
    return c.json({ last: await lastTimes(db, c.get("user").id, body.data.keys) });
  });

  return app;
}
