import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { type auditLog, events } from "../../db/schema/index.js";
import type { CanonicalStrengthExercise } from "../../ingest/canonical.js";
import { type StoredStrengthExercise, readStrength, setWorkoutStrength } from "../../ingest/strength.js";
import { createIngestContext, writeBatch } from "../../ingest/writer.js";
import { LOAD_TYPES, SET_TYPES } from "../../metrics/strength.js";
import { getActivity } from "../../read/activities.js";
import { type ToolContext, ToolError, audit, defineTool } from "../context.js";
import { needConsent, userTime, when } from "./write.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Not a valid id");

const setInput = z.object({
  reps: z.number().int().min(1).max(1000).optional().describe("Repetitions. Leave out for a timed set."),
  weightKg: z.number().min(0).max(1000).optional().describe("Weight in kilograms (convert pounds first). Its meaning depends on loadType. Leave out when the user did not say."),
  loadType: z.enum(LOAD_TYPES).optional()
    .describe("external (default): weightKg is the load lifted. bodyweight: no added load, no weightKg. weighted_bodyweight: weightKg is added to body weight (e.g. weighted pull-up). assisted: weightKg is taken off body weight."),
  setType: z.enum(SET_TYPES).optional().describe("normal (default), warm_up, drop or failure."),
  rir: z.number().min(0).max(20).optional().describe("Repetitions in reserve, if the user said."),
  rpe: z.number().min(1).max(10).optional().describe("Rate of perceived exertion 1–10, if the user said."),
  durationS: z.number().positive().max(4 * 3600).optional().describe("Duration in seconds, for timed sets such as a plank or a carry."),
  repeat: z.number().int().min(1).max(20).optional().describe("Number of identical sets in a row (default 1): 3 sets of 8 at 80 kg is one entry with repeat 3."),
});

const exerciseInput = z.object({
  name: z.string().min(1).max(120).describe("Exercise name as the user says it, e.g. \"Barbell back squat\". Use the same name each time so progress can be followed; get_strength_progress lists names already used."),
  canonicalExerciseId: z.string().min(1).max(120).optional().describe("Stable exercise id if one is known, e.g. from get_strength_progress. Otherwise leave out."),
  supersetGroup: z.string().min(1).max(8).optional().describe("Give the same letter to exercises done as a superset."),
  notes: z.string().min(1).max(500).optional().describe("Short note, e.g. a form cue or how it felt."),
  sets: z.array(setInput).min(1).max(40).describe("Sets in the order performed."),
});

const exercisesInput = z.array(exerciseInput).max(40);
type ExercisesInput = z.infer<typeof exercisesInput>;

/** Checks the sets make sense and expands `repeat` into separate sets. */
function toCanonical(exercises: ExercisesInput): CanonicalStrengthExercise[] {
  return exercises.map((exercise) => {
    const sets = exercise.sets.flatMap(({ repeat, ...set }, index) => {
      const where = `${exercise.name}, set ${index + 1}`;
      const loadType = set.loadType ?? "external";
      if (set.reps === undefined && set.durationS === undefined) throw new ToolError(`${where}: give reps, or durationS for a timed set.`);
      if (loadType === "bodyweight" && set.weightKg) throw new ToolError(`${where}: a bodyweight set has no weightKg. For added weight use loadType weighted_bodyweight.`);
      if ((loadType === "weighted_bodyweight" || loadType === "assisted") && !set.weightKg) throw new ToolError(`${where}: loadType ${loadType} needs weightKg (the weight added or taken off).`);
      const one = {
        setType: set.setType ?? ("normal" as const),
        loadType,
        reps: set.reps ?? null,
        // An external load of zero is "not said", not a lift of nothing.
        weightKg: set.weightKg ? set.weightKg : null,
        rir: set.rir ?? null,
        rpe: set.rpe ?? null,
        durationS: set.durationS ?? null,
      };
      return Array.from({ length: repeat ?? 1 }, () => one);
    });
    if (sets.length > 60) throw new ToolError(`${exercise.name}: at most 60 sets per exercise.`);
    return { name: exercise.name.trim(), canonicalExerciseId: exercise.canonicalExerciseId ?? null, supersetGroup: exercise.supersetGroup ?? null, notes: exercise.notes ?? null, sets };
  });
}

const count = (exercises: Array<{ sets: unknown[] }>) => ({ exercises: exercises.length, sets: exercises.reduce((sum, exercise) => sum + exercise.sets.length, 0) });

interface StrengthSnapshot {
  exercises: StoredStrengthExercise[];
  editedFields: string[];
}

/** Puts a workout's exercises back to an earlier snapshot. Used by undo_change. */
export async function revertStrength(ctx: ToolContext, change: typeof auditLog.$inferSelect): Promise<void> {
  const before = change.before as StrengthSnapshot;
  const [event] = await ctx.db.select({ editedFields: events.editedFields }).from(events).where(and(eq(events.id, change.entityId), eq(events.userId, ctx.userId)));
  if (!event) throw new ToolError("That activity no longer exists, so its exercises cannot be put back.");
  // Only this change's own mark is taken back: marks set by other edits since (a new title or sport) stay.
  const editedFields = before.editedFields.includes("strength") ? event.editedFields : event.editedFields.filter((field) => field !== "strength");
  await setWorkoutStrength(ctx.db, ctx.userId, change.entityId, before.exercises, editedFields);
}

/** Write tools for strength training: log a workout with exercises and sets, and replace the exercises of a workout. */
export function registerStrengthWriteTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "log_strength_workout",
    title: "Log a strength workout",
    description:
      "Records a strength-training session from what the user tells you: the exercises in order, each with its sets (repetitions, weight in kilograms, or a duration for timed sets). Leave out anything the user did not state rather than guessing. " +
      "If a watch already recorded the session (check list_activities for that day), do not log it again: add the exercises to that activity with set_strength_exercises. " +
      "The workout appears in list_activities (sport training, sub-sport strength_training) and its exercises in get_activity.",
    access: "write",
    input: {
      startAt: when,
      durationS: z.number().int().min(60).max(12 * 3600).describe("Duration of the session in seconds."),
      name: z.string().min(1).max(120).optional().describe("Short title, e.g. \"Upper body\"."),
      exercises: exercisesInput.min(1).describe("Exercises in the order performed."),
    },
    run: async (input) => {
      needConsent(ctx, "activity");
      const strength = toCanonical(input.exercises);
      const start = userTime(ctx, input.startAt);
      const ingest = await createIngestContext(db, userId, { provider: "assistant" });
      const result = await writeBatch(ingest, {
        workouts: [
          {
            externalId: randomUUID(),
            startAt: start.instant,
            endAt: new Date(start.instant.getTime() + input.durationS * 1000),
            utcOffsetSeconds: start.utcOffsetSeconds,
            timeZone: ctx.profile.timeZone,
            entryMethod: "assistant",
            name: input.name ?? null,
            sport: "training",
            subSport: "strength_training",
            summary: { elapsedTimeS: input.durationS, movingTimeS: input.durationS },
            strength,
          },
        ],
      });
      const id = result.workoutIds[0]!;
      const activity = (await getActivity(db, userId, id))!;
      // Recorded as the creation of an activity, so undo_change removes the whole workout.
      const changeId = await audit(ctx, { tool: "log_strength_workout", entityType: "activity", entityId: id, action: "create", after: { name: activity.name, sport: activity.sport, startAt: activity.startAt, ...count(strength) } });
      const shadowedBy = activity.alsoReportedBy.find((copy) => copy.primary);
      return {
        saved: true,
        changeId,
        activityId: id,
        localDate: activity.localDate,
        ...count(strength),
        ...(shadowedBy
          ? {
              warning:
                `Another source already recorded a workout at this time (activity ${shadowedBy.id}), so that recording is shown instead of this entry. ` +
                ((await readStrength(db, id)).length === 0
                  ? `The exercises were added to activity ${shadowedBy.id}; change them there with set_strength_exercises.`
                  : `Activity ${shadowedBy.id} already has exercises, so these were not added to it. Call undo_change with this changeId, then set_strength_exercises on activity ${shadowedBy.id}.`),
            }
          : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "set_strength_exercises",
    title: "Set the exercises of a workout",
    description:
      "Replaces the full list of exercises and sets of one workout. Use it to correct or add to a logged strength workout, to add exercises to a session a watch recorded, or (with an empty list) to remove them. " +
      "Read the current list with get_activity first and send the whole corrected list: anything left out is removed. The change survives later syncs from the device and can be reversed with undo_change. " +
      "To remove the whole workout use delete_activity.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.describe("Activity id from list_activities."),
      exercises: exercisesInput.describe("All exercises of the workout in order, each with all its sets. An empty list removes them."),
    },
    run: async (input) => {
      needConsent(ctx, "activity");
      const [event] = await db.select().from(events).where(and(eq(events.id, input.id), eq(events.userId, userId), eq(events.category, "workout")));
      if (!event) throw new ToolError("No activity with that id. Use list_activities to find valid ids.");
      if (event.deletedAt) throw new ToolError("That activity is deleted. Undo the deletion first (list_changes, then undo_change).");
      const strength = toCanonical(input.exercises);
      const before: StrengthSnapshot = { exercises: await readStrength(db, input.id), editedFields: event.editedFields };
      if (before.exercises.length === 0 && strength.length === 0) throw new ToolError("This activity has no exercises, so there is nothing to remove.");
      const editedFields = [...new Set([...event.editedFields, "strength"])];
      await setWorkoutStrength(db, userId, input.id, strength, editedFields);
      const after: StrengthSnapshot = { exercises: await readStrength(db, input.id), editedFields };
      const changeId = await audit(ctx, { tool: "set_strength_exercises", entityType: "strength", entityId: input.id, action: before.exercises.length === 0 ? "create" : strength.length === 0 ? "delete" : "update", before, after });
      return { saved: true, changeId, activityId: input.id, ...count(strength), replaced: count(before.exercises) };
    },
  });
}
