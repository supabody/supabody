import { type StrengthProgram, STRENGTH_PROGRAMS, countSets, defaultWeekdays, findProgram, programCalendar } from "@supabody/shared";
import { and, eq, gte, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type auditLog, plannedWorkouts, programEnrollments } from "../db/schema/index.js";
import { addDays } from "../ingest/time.js";
import { type ToolContext, ToolError, audit } from "../mcp/context.js";
import { insertPlanned, removePlanned, restorePlanned, settle } from "../mcp/tools/planning.js";
import type { Planning } from "../planning/push.js";
import { maxesOn } from "./maxes.js";
import { webContext } from "./session.js";

/**
 * Ready-made strength programs: list them, start one, stop it. A started program is written as
 * planned workouts (source "program") up to six weeks ahead; the hourly job moves the window on.
 * A session never goes on a day that already has a strength workout, and days the user changed
 * are theirs: stopping a program leaves them, like completed days.
 */

/** How far ahead program sessions are written. */
export const PROGRAM_WINDOW_DAYS = 42;

type Enrollment = typeof programEnrollments.$inferSelect;

/** A program as the tools and the web app show it; with `withWorkouts`, every workout of its first week. */
export function programView(program: StrengthProgram, withWorkouts = false) {
  return {
    id: program.id,
    name: program.name,
    summary: program.summary,
    about: program.about,
    level: program.level,
    daysPerWeek: program.daysPerWeek,
    weeks: program.weeks,
    sessionMinutes: program.sessionMinutes,
    equipment: program.equipment,
    mainLifts: program.mainLifts.map(([exerciseId, name]) => ({ exerciseId, name })),
    defaultWeekdays: defaultWeekdays(program.daysPerWeek),
    ...(withWorkouts
      ? {
          firstWeek: Array.from({ length: program.daysPerWeek }, (_, index) => {
            const workout = program.workout(1, index + 1);
            return { day: index + 1, name: workout.name, exercises: workout.exercises.length, sets: countSets(workout.exercises), prescription: workout.exercises };
          }),
        }
      : {}),
  };
}

export const listPrograms = () => STRENGTH_PROGRAMS.map((program) => programView(program));

export async function activeEnrollment(db: Db, userId: string): Promise<Enrollment | null> {
  const [row] = await db.select().from(programEnrollments).where(and(eq(programEnrollments.userId, userId), eq(programEnrollments.status, "active")));
  return row ?? null;
}

/** The program the user follows, with how far along it is. */
export async function enrollmentView(db: Db, userId: string, today: string) {
  const enrollment = await activeEnrollment(db, userId);
  if (!enrollment) return null;
  const program = findProgram(enrollment.programId);
  if (!program) return null;
  const calendar = programCalendar(program, enrollment.startDate, enrollment.weekdays);
  const days = await db
    .select({ id: plannedWorkouts.id, status: plannedWorkouts.status, date: plannedWorkouts.scheduledDate, session: plannedWorkouts.programSession, name: plannedWorkouts.name })
    .from(plannedWorkouts)
    .where(and(eq(plannedWorkouts.userId, userId), eq(plannedWorkouts.programEnrollmentId, enrollment.id)));
  const next = days.filter((day) => day.status === "planned" && day.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0];
  const passed = calendar.filter((slot) => slot.date < today).length;
  return {
    id: enrollment.id,
    programId: program.id,
    name: program.name,
    startDate: enrollment.startDate,
    weekdays: enrollment.weekdays,
    endDate: calendar.at(-1)?.date ?? enrollment.startDate,
    week: Math.min(program.weeks, Math.floor(passed / program.daysPerWeek) + 1),
    weeks: program.weeks,
    completed: days.filter((day) => day.status === "completed").length,
    skipped: days.filter((day) => day.status === "skipped").length,
    missed: days.filter((day) => day.status === "missed").length,
    sessions: calendar.length,
    next: next ? { id: next.id, date: next.date, name: next.name } : null,
  };
}

/**
 * Writes the sessions of an enrollment that fall between today and the end of the window and are
 * not written yet. Returns the ids written, and the dates left out because they already held a
 * strength workout.
 */
export async function scheduleEnrollment(ctx: ToolContext, enrollment: Enrollment): Promise<{ created: string[]; leftOut: string[]; finished: boolean }> {
  const program = findProgram(enrollment.programId);
  if (!program) return { created: [], leftOut: [], finished: false };
  const until = addDays(ctx.today, PROGRAM_WINDOW_DAYS - 1);
  const calendar = programCalendar(program, enrollment.startDate, enrollment.weekdays);
  const due = calendar.filter((slot) => slot.date >= ctx.today && slot.date <= until);
  const created: string[] = [];
  const leftOut: string[] = [];
  if (due.length) {
    const written = new Set(
      (await ctx.db.select({ session: plannedWorkouts.programSession }).from(plannedWorkouts).where(eq(plannedWorkouts.programEnrollmentId, enrollment.id))).map((row) => row.session),
    );
    // A day that already holds a strength workout from anywhere else keeps it.
    const taken = new Set(
      (
        await ctx.db
          .select({ date: plannedWorkouts.scheduledDate, enrollment: plannedWorkouts.programEnrollmentId })
          .from(plannedWorkouts)
          .where(and(eq(plannedWorkouts.userId, ctx.userId), eq(plannedWorkouts.subSport, "strength_training"), gte(plannedWorkouts.scheduledDate, ctx.today)))
      )
        .filter((row) => row.enrollment !== enrollment.id)
        .map((row) => row.date),
    );
    for (const slot of due) {
      if (written.has(slot.index)) continue;
      if (taken.has(slot.date)) {
        leftOut.push(slot.date);
        continue;
      }
      const workout = program.workout(slot.week, slot.day);
      const { id } = await insertPlanned(
        ctx,
        { date: slot.date, name: workout.name, description: `${program.name}: week ${slot.week} of ${program.weeks}, day ${slot.day}.`, strength: workout.exercises },
        null,
        "program",
        { enrollmentId: enrollment.id, session: slot.index },
      );
      created.push(id);
    }
  }
  const finished = (calendar.at(-1)?.date ?? enrollment.startDate) < ctx.today;
  if (finished) await ctx.db.update(programEnrollments).set({ status: "finished", updatedAt: new Date() }).where(eq(programEnrollments.id, enrollment.id));
  return { created, leftOut, finished };
}

export interface StartProgramInput {
  programId: string;
  startDate?: string | undefined;
  weekdays?: number[] | undefined;
}

/** Starts a program. One at a time: another active program must be stopped first. */
export async function startProgram(ctx: ToolContext, input: StartProgramInput, tool: string) {
  if (!ctx.consents.has("activity")) throw new ToolError("Planned workouts are activity data. The user must allow Supabody to store activities first (Settings → Privacy and data).");
  const program = findProgram(input.programId);
  if (!program) throw new ToolError(`No program "${input.programId}". get_programs lists them.`);
  const current = await activeEnrollment(ctx.db, ctx.userId);
  if (current) throw new ToolError(`The user already follows ${findProgram(current.programId)?.name ?? "a program"}. Stop it first (stop_program), if the user wants to switch.`);
  const startDate = input.startDate ?? ctx.today;
  if (startDate < ctx.today) throw new ToolError("startDate is in the past; programs start today or later.");
  if (startDate > addDays(ctx.today, 90)) throw new ToolError("startDate is more than 90 days ahead.");
  const weekdays = [...new Set(input.weekdays ?? defaultWeekdays(program.daysPerWeek))].sort((a, b) => a - b);
  if (weekdays.length !== program.daysPerWeek || weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
    throw new ToolError(`${program.name} has ${program.daysPerWeek} sessions a week: give ${program.daysPerWeek} different weekdays (1 = Monday … 7 = Sunday).`);
  }
  const [enrollment] = await ctx.db.insert(programEnrollments).values({ userId: ctx.userId, programId: program.id, startDate, weekdays }).returning();
  const result = await scheduleEnrollment(ctx, enrollment!);
  const changeId = await audit(ctx, { tool, entityType: "program_enrollment", entityId: enrollment!.id, action: "create", before: null, after: { programId: program.id, startDate, weekdays, plannedIds: result.created } });
  const dates = await datesOf(ctx, result.created);
  await settle(ctx, dates);
  return {
    started: true,
    changeId,
    enrollmentId: enrollment!.id,
    program: program.name,
    startDate,
    weekdays,
    plannedWorkouts: result.created.length,
    plannedThrough: dates.sort().at(-1) ?? null,
    ...(result.leftOut.length ? { leftOutBecauseDayHadStrengthWorkout: result.leftOut } : {}),
    missingMaxes: await missingMaxes(ctx, program),
  };
}

async function datesOf(ctx: ToolContext, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  return (await ctx.db.select({ date: plannedWorkouts.scheduledDate }).from(plannedWorkouts).where(inArray(plannedWorkouts.id, ids))).map((row) => row.date);
}

/** Main lifts of a program without a max on record: their planned sets have no weight until one is set. */
export async function missingMaxes(ctx: Pick<ToolContext, "db" | "userId" | "today">, program: StrengthProgram) {
  const maxes = await maxesOn(ctx.db, ctx.userId, addDays(ctx.today, 366), program.mainLifts.map(([id]) => id));
  return program.mainLifts.filter(([id]) => !maxes.has(id)).map(([exerciseId, name]) => ({ exerciseId, name }));
}

/** Days of an enrollment that stopping takes away: still to come, not done, not changed by the user. */
async function removableDays(ctx: ToolContext, enrollmentId: string) {
  return ctx.db
    .select()
    .from(plannedWorkouts)
    .where(and(eq(plannedWorkouts.userId, ctx.userId), eq(plannedWorkouts.programEnrollmentId, enrollmentId), eq(plannedWorkouts.status, "planned"), eq(plannedWorkouts.userModified, false), gte(plannedWorkouts.scheduledDate, ctx.today)));
}

/** Stops the active program and removes its days still to come (keeping days the user changed). */
export async function stopProgram(ctx: ToolContext, tool: string) {
  const enrollment = await activeEnrollment(ctx.db, ctx.userId);
  if (!enrollment) throw new ToolError("The user is not following a program.");
  const rows = await removableDays(ctx, enrollment.id);
  const removed = await removePlanned(ctx, rows);
  await ctx.db.update(programEnrollments).set({ status: "stopped", stoppedAt: new Date(), updatedAt: new Date() }).where(eq(programEnrollments.id, enrollment.id));
  const changeId = await audit(ctx, { tool, entityType: "program_enrollment", entityId: enrollment.id, action: "update", before: { status: "active", removed }, after: { status: "stopped" } });
  await settle(ctx, [...new Set(rows.map((row) => row.scheduledDate))]);
  return { stopped: true, changeId, program: findProgram(enrollment.programId)?.name ?? enrollment.programId, removedPlannedWorkouts: rows.length };
}

/** undo_change for starting or stopping a program. */
export async function revertProgram(ctx: ToolContext, change: typeof auditLog.$inferSelect): Promise<void> {
  const [enrollment] = await ctx.db.select().from(programEnrollments).where(and(eq(programEnrollments.id, change.entityId), eq(programEnrollments.userId, ctx.userId)));
  if (!enrollment) throw new ToolError("That program is no longer on record.");
  if (change.action === "create") {
    const rows = await removableDays(ctx, enrollment.id);
    await removePlanned(ctx, rows);
    await ctx.db.delete(programEnrollments).where(eq(programEnrollments.id, enrollment.id));
    return settle(ctx, [...new Set(rows.map((row) => row.scheduledDate))]);
  }
  const other = await activeEnrollment(ctx.db, ctx.userId);
  if (other && other.id !== enrollment.id) throw new ToolError("Another program has been started since. Stop it first, then undo this.");
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any -- a JSON snapshot written by stopProgram */
  const dates = await restorePlanned(ctx, (change.before as any).removed ?? {});
  await ctx.db.update(programEnrollments).set({ status: "active", stoppedAt: null, updatedAt: new Date() }).where(eq(programEnrollments.id, enrollment.id));
  const result = await scheduleEnrollment(ctx, { ...enrollment, status: "active" });
  await settle(ctx, [...new Set([...dates, ...(await datesOf(ctx, result.created))])]);
}

/** Hourly: moves every active program's window on. */
export async function scheduleActivePrograms(db: Db, planning?: Planning): Promise<number> {
  const rows = await db.select().from(programEnrollments).where(eq(programEnrollments.status, "active"));
  let created = 0;
  for (const enrollment of rows) {
    const ctx = { ...(await webContext(db, enrollment.userId, planning)), clientId: "program" };
    if (!ctx.consents.has("activity")) continue;
    const result = await scheduleEnrollment(ctx, enrollment);
    if (result.created.length) await settle(ctx, await datesOf(ctx, result.created));
    created += result.created.length;
  }
  return created;
}
