import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getExercise, searchExercises } from "../../read/exercises.js";
import { type ToolContext, ToolError, defineTool } from "../context.js";

/** Read tools for the exercise library: resolve names to exercise ids, and look one exercise up. */
export function registerExerciseTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;
  const absolute = (url: string) => (url.startsWith("/") && ctx.publicUrl ? `${ctx.publicUrl}${url}` : url);

  defineTool(server, ctx, z, {
    name: "search_exercises",
    title: "Search the exercise library",
    description:
      "Matches strength exercise names against the user's own recent exercises and the Supabody exercise library (about 1,700 exercises). Pass one name (query) or up to 30 (queries) in one call. " +
      "Results with source \"recent\" are exercises the user has logged in the last year, with the date last done; use their exerciseId so progress stays on one exercise. Library results give exerciseId, muscle group, equipment and trackingType " +
      "(how sets are logged: weight_reps, bodyweight_reps, duration, weight_duration, distance, weight_distance or distance_duration). get_exercise gives one exercise's full details.",
    access: "read",
    input: {
      query: z.string().min(1).max(100).optional().describe("One exercise name, e.g. \"incline dumbbell press\"."),
      queries: z.array(z.string().min(1).max(100)).min(1).max(30).optional().describe("Up to 30 exercise names, resolved in one call."),
      limit: z.number().int().min(1).max(30).optional().describe("Results per name. Default 10."),
    },
    run: async (input) => {
      const queries = [...(input.query ? [input.query] : []), ...(input.queries ?? [])];
      if (queries.length === 0) throw new ToolError("Give an exercise name in query, or several in queries.");
      return { queries: await searchExercises(db, userId, ctx.today, queries.slice(0, 30), input.limit ?? 10) };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_exercise",
    title: "Get one exercise",
    description:
      "Returns one exercise by its exerciseId (from search_exercises): name, primary and secondary muscles, muscle group, equipment, category, level, trackingType, step-by-step instructions, pictures and videos, " +
      "and yourHistory (sessions and last date) when the user has logged it. Library text and pictures come from openly licensed sources: credit gives the licence and authors, and must be shown with them. " +
      "An id that is neither in the library nor among the user's own exercises returns found: false.",
    access: "read",
    input: { exerciseId: z.string().min(1).max(200).describe("An exerciseId from search_exercises, e.g. \"Barbell_Bench_Press_-_Medium_Grip\".") },
    run: async (input) => {
      const exercise = await getExercise(db, userId, ctx.today, input.exerciseId);
      if (exercise.found && "media" in exercise) return { ...exercise, media: exercise.media.map((item) => ({ ...item, url: absolute(item.url) })) };
      return exercise;
    },
  });
}
