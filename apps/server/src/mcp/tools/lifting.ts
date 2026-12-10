import type { McpServer } from "@modelcontextprotocol/server";
import { findProgram, sessionCounts } from "@supabody/shared";
import { z } from "zod";
import { getStrengthSummary } from "../../read/strength-summary.js";
import { removeMax, setMax } from "../../strength/maxes.js";
import { enrollmentView, listPrograms, missingMaxes, programView, startProgram, stopProgram } from "../../strength/programs.js";
import { activeSession } from "../../strength/session.js";
import { type ToolContext, ToolError, dateRange, defineTool } from "../context.js";

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

/**
 * Strength tools beyond logging: the workout in progress in the app, lifter maxes, ready-made
 * programs and the weekly summary by muscle.
 */
export function registerLiftingTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "get_active_session",
    title: "Get the workout in progress",
    description:
      "Returns the strength workout the user is doing right now in the Supabody app, if any: its name, when it started, the planned workout it came from, and each exercise with its sets as planned and as logged so far (done: true once ticked). " +
      "Read-only: the user logs and finishes it in the app. When finished it becomes an activity (list_activities).",
    access: "read",
    input: {},
    run: async () => {
      const session = await activeSession(db, userId);
      if (!session) return { inProgress: false };
      const counts = sessionCounts(session.state);
      return {
        inProgress: true,
        id: session.id,
        name: session.name,
        startedAt: session.startedAt,
        plannedWorkoutId: session.plannedWorkoutId,
        setsLogged: counts.done,
        setsTotal: counts.sets,
        exercises: session.state.exercises.map((exercise) => ({
          name: exercise.name,
          exerciseId: exercise.exerciseId ?? null,
          ...(exercise.supersetGroup ? { supersetGroup: exercise.supersetGroup } : {}),
          ...(exercise.note ? { note: exercise.note } : {}),
          ...(exercise.userNote ? { userNote: exercise.userNote } : {}),
          sets: exercise.sets.map(({ key: _key, ...set }) => set),
        })),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "update_max",
    title: "Set a lifter max",
    description:
      "Sets the one-repetition maximum (1RM) the user works from for one exercise, and optionally the training max as a percent of it (default 90, or the percent set before). " +
      "Planned sets that give their weight as load (a percent of oneRepMax or trainingMax) take it from here: their weights are recomputed for planned days from today on, rounded to the user's weight step. " +
      "Use a max the user states or a recent tested single; get_athlete_settings shows each max with the estimate from the user's own sets. With remove: true the max is taken away (planned weights stay as they are). Reversible with undo_change.",
    access: "write",
    input: {
      exerciseId: z.string().min(1).max(120).describe("exerciseId from search_exercises, e.g. \"Barbell_Squat\"."),
      oneRepMaxKg: z.number().min(1).max(600).optional().describe("One-repetition maximum in kilograms (convert pounds first). Required unless remove."),
      trainingMaxPct: z.number().min(50).max(100).optional().describe("Training max as a percent of the 1RM. Default: the one set before, else 90."),
      effectiveFrom: localDate.optional().describe("From this local date on. Default today."),
      remove: z.boolean().optional().describe("Remove the max (from effectiveFrom only, if given)."),
    },
    run: async (input) => {
      if (input.remove) return removeMax(ctx, input.exerciseId, input.effectiveFrom, "update_max");
      if (input.oneRepMaxKg === undefined) throw new ToolError("Give oneRepMaxKg, or remove: true.");
      return setMax(ctx, { exerciseId: input.exerciseId, oneRepMaxKg: input.oneRepMaxKg, trainingMaxPct: input.trainingMaxPct, effectiveFrom: input.effectiveFrom }, "update_max");
    },
  });

  defineTool(server, ctx, z, {
    name: "get_programs",
    title: "List strength programs",
    description:
      "Lists the ready-made strength programs Supabody offers (beginner barbell, push/pull/legs, upper/lower, a four-week wave), each with sessions per week, length, level, equipment and the main lifts that have no max yet (missingMaxes), and the program the user follows now (current), if any. " +
      "get_program shows one in full. A program you design yourself is better written with plan_workouts.",
    access: "read",
    input: {},
    run: async () => {
      const programs = [];
      for (const program of listPrograms()) programs.push({ ...program, missingMaxes: await missingMaxes(ctx, findProgram(program.id)!) });
      return { programs, current: await enrollmentView(db, userId, ctx.today) };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_program",
    title: "Get one strength program",
    description:
      "Returns one program: what it is, how it progresses, its main lifts, which of them have no max yet (their weights stay empty until update_max), and every workout of its first week set by set. Loads are a percent of the training max.",
    access: "read",
    input: { programId: z.string().min(1).max(60).describe("id from get_programs.") },
    run: async (input) => {
      const program = findProgram(input.programId);
      if (!program) throw new ToolError(`No program "${input.programId}". get_programs lists them.`);
      return { ...programView(program, true), missingMaxes: await missingMaxes(ctx, program) };
    },
  });

  defineTool(server, ctx, z, {
    name: "start_program",
    title: "Start a strength program",
    description:
      "Starts a program for the user: its sessions are planned on the chosen weekdays from startDate, six weeks ahead, and kept six weeks ahead from then on (source \"program\"). " +
      "A day that already has a strength workout keeps it, and the session for that day is left out. Set the maxes of the main lifts first (get_program lists missing ones) so the sets have weights. " +
      "One program at a time. Reversible with undo_change, or end it with stop_program.",
    access: "write",
    input: {
      programId: z.string().min(1).max(60).describe("id from get_programs."),
      startDate: localDate.optional().describe("First possible day, today or later. Default today."),
      weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional().describe("ISO weekdays, 1 = Monday … 7 = Sunday, as many as the program's sessions per week. Default: spread over the week."),
    },
    run: async (input) => startProgram(ctx, input, "start_program"),
  });

  defineTool(server, ctx, z, {
    name: "stop_program",
    title: "Stop the strength program",
    description: "Stops the program the user follows and removes its planned days still to come. Days already done, skipped, or changed by the user stay. Reversible with undo_change.",
    access: "write",
    destructive: true,
    input: {},
    run: async () => stopProgram(ctx, "stop_program"),
  });

  defineTool(server, ctx, z, {
    name: "get_strength_summary",
    title: "Get the strength summary by week and muscle",
    description:
      "Strength training per week (Monday to Sunday): workouts, work sets, volume (kg × reps on loaded sets), work sets per muscle and per muscle group, and the planned strength days planned, completed, skipped and missed. " +
      "A set counts 1 for each primary muscle of its exercise and 0.5 for each secondary one; exercises the library does not know are listed apart. Use it to check balance between muscle groups. Defaults to the last 4 weeks.",
    access: "read",
    input: { from: localDate.optional(), to: localDate.optional() },
    run: async (input) => {
      const range = dateRange(ctx, input.from, input.to, 28, 366);
      return getStrengthSummary(db, userId, range.from, range.to);
    },
  });

}
