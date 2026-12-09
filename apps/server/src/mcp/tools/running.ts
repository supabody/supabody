import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { addDays } from "../../ingest/time.js";
import { estimateRaceRange } from "../../metrics/race.js";
import { criticalSpeed, paceBands, paceText, runningBase } from "../../metrics/running-base.js";
import { thresholdsOn } from "../../ingest/writer.js";
import { type PlanCheck, checkPlanned } from "../../planning/check.js";
import { listGoals } from "../../planning/store.js";
import { getBestEfforts, getThresholdSuggestions } from "../../read/training.js";
import { listRuns } from "../../read/running.js";
import { type ToolContext, ToolError, defineTool } from "../context.js";
import { plannedWorkoutInput } from "./planning.js";

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

/** The check's result in the words an assistant acts on. */
export function checkView(check: PlanCheck) {
  const strong = check.flags.filter((flag) => flag.level === "strong").length;
  const warn = check.flags.filter((flag) => flag.level === "warn").length;
  return {
    from: check.from,
    to: check.to,
    weeks: check.weeks,
    flags: check.flags,
    summary:
      check.flags.length === 0
        ? "No concerns found."
        : `${strong} strong and ${warn} other warning(s), ${check.flags.length - strong - warn} note(s). Each flag says why; fix strong ones before writing unless the user chose otherwise.`,
    ...(check.estimatedDistances ? { distanceNote: "Some run distances were worked out from planned time and the user's typical speed; give distanceM for better checks." } : {}),
  };
}

/** Running tools: the base a running plan starts from, and checks of planned weeks before and after writing. */
export function registerRunningTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "get_running_base",
    title: "Get the user's running base",
    description:
      "Returns what a running plan starts from, in one call: running distance, time and number of runs per week for the last 12 weeks, the average of the last four full weeks, the longest run in the last 30 and 90 days, the user's typical running speed, " +
      "best efforts of the last 90 days, a critical-speed estimate when there are hard efforts of 2–20 minutes, a finishing-time range for each upcoming running goal with a distance, " +
      "and paces: the threshold pace on record or one suggested from recent bests, with the pace per kilometre for each session type (easy, long run, marathon, half-marathon, threshold, 10 km and 5 km pace). " +
      "Ranges and estimates are rough guides from training data, not predictions.",
    access: "read",
    input: {},
    output: {
      today: z.string(),
      weeks: z.array(z.looseObject({ weekStart: z.string(), runs: z.number(), distanceM: z.number(), durationS: z.number() })),
      recent: z.looseObject({ weeklyDistanceM: z.number(), weeklyDurationS: z.number(), runsPerWeek: z.number() }),
      longest30Days: z.looseObject({ date: z.string(), distanceM: z.number() }).nullable(),
      longest90Days: z.looseObject({ date: z.string(), distanceM: z.number() }).nullable(),
      typicalSpeedMps: z.number().nullable(),
      criticalSpeed: z.looseObject({ speedMps: z.number(), dPrimeM: z.number() }).nullable(),
      goals: z.array(z.looseObject({ id: z.string(), name: z.string(), estimatedRangeS: z.object({ fast: z.number(), slow: z.number() }).nullable() })),
      paces: z.looseObject({
        thresholdPaceMps: z.number().nullable(),
        source: z.enum(["settings", "suggested", "none"]),
        bands: z.array(z.looseObject({ session: z.string(), percentThreshold: z.object({ low: z.number(), high: z.number() }), perKm: z.string() })),
        note: z.string(),
      }),
    },
    run: async () => {
      const runs = await listRuns(db, userId, addDays(ctx.today, -7 * 12 - 6), ctx.today);
      const base = runningBase(runs, ctx.today);
      const bests = (await getBestEfforts(db, userId, { from: addDays(ctx.today, -89), to: ctx.today, sport: "running" }))[0]?.pace ?? [];
      const cs = criticalSpeed(bests);
      const goals = (await listGoals(db, userId, ctx.today)).filter((goal) => goal.sport === "running" && goal.distanceM);
      const settings = await thresholdsOn(db, userId, ctx.today);
      const suggestion = (await getThresholdSuggestions(db, userId, ctx.today)).find((candidate) => candidate.field === "thresholdPaceMps");
      const current = settings.thresholdPaceMps ?? null;
      const threshold = current ?? suggestion?.suggested ?? null;
      const paces = {
        thresholdPaceMps: threshold,
        source: current ? ("settings" as const) : suggestion ? ("suggested" as const) : ("none" as const),
        bands: threshold ? paceBands(threshold) : [],
        note: current
          ? `Threshold pace ${paceText(current)} /km from the user's settings.` +
            (suggestion ? ` Recent bests suggest it is out of date: ${suggestion.reason} Offer to update it with set_athlete_settings (thresholdPaceMps ${suggestion.suggested}) before writing targets.` : "")
          : suggestion
            ? `No threshold pace is set. ${suggestion.reason} The bands use it; confirm it with the user and save it with set_athlete_settings (thresholdPaceMps ${suggestion.suggested}) so percent_threshold targets work.`
            : "No threshold pace is set and there are no recent 5 or 10 km bests to suggest one. Ask for a recent race time, or plan with effort (RPE) targets until there is one.",
      };
      return {
        today: ctx.today,
        ...base,
        bestEfforts: bests.map((effort) => ({ distanceM: effort.distanceM, timeS: effort.timeS, date: effort.date, activityId: effort.activityId })),
        criticalSpeed: cs,
        goals: goals.map((goal) => {
          const range = estimateRaceRange(goal.distanceM!, bests, base.recent.weeklyDistanceM || null);
          return {
            id: goal.id,
            name: goal.name,
            date: goal.date,
            daysAway: goal.daysAway,
            distanceM: goal.distanceM,
            targetTimeS: goal.targetTimeS,
            estimatedRangeS: range ? { fast: range.fastS, slow: range.slowS } : null,
            ...(range ? { estimateNote: range.note } : { estimateNote: "No recent best efforts of 1 km or more to estimate from." }),
          };
        }),
        paces,
        ...(runs.length === 0 ? { note: "No runs recorded in the last 12 weeks. Ask the user what running they do now before planning." } : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "check_planned_workouts",
    title: "Check planned workouts",
    description:
      "Checks planned training against guardrails from research on running plans, and saves nothing. Pass workouts (the same shape as plan_workouts, with replaceDays as there) to check a draft before writing it, or from and to to check what is already planned. " +
      "Returns per-week totals (workouts, runs, running distance, time, training stress, hard sessions, share of easy time) and flags, strongest first, each with a plain reason and a source key: a single run more than 10 % longer than the longest of the 30 days before, weekly running up more than 30 % over two weeks, hard sessions on consecutive days, many hard sessions or little easy running in a week, no lighter week for five weeks, a missing or very deep taper before an A race, fitness rising faster than about 6 points a week, and days that do not fit the user's usual week. " +
      "Structured steps with targets, or a load, let it tell hard sessions from easy ones.",
    access: "read",
    input: {
      workouts: z.array(plannedWorkoutInput).min(1).max(60).optional().describe("Draft workouts, as for plan_workouts. Leave out to check what is planned."),
      replaceDays: z.boolean().optional().describe("As in plan_workouts: the drafts replace what is planned on their dates. Default false."),
      from: localDate.optional().describe("First day to check. Default: the Monday of the first draft's week, else today."),
      to: localDate.optional().describe("Last day to check. Default: the Sunday of the last draft's week, else 27 days after today."),
    },
    output: {
      from: z.string(),
      to: z.string(),
      weeks: z.array(z.looseObject({ weekStart: z.string(), runs: z.number(), runDistanceM: z.number(), load: z.number(), hardSessions: z.number(), easyShare: z.number().nullable() })),
      flags: z.array(z.looseObject({ code: z.string(), level: z.enum(["strong", "warn", "note"]), message: z.string(), source: z.string() })),
      summary: z.string(),
    },
    run: async (input) => {
      if (input.from && input.to && input.from > input.to) throw new ToolError(`"from" (${input.from}) is after "to" (${input.to}).`);
      if (input.to && input.to < ctx.today) throw new ToolError(`"to" (${input.to}) is before today (${ctx.today}). Use get_plan_compliance for past weeks.`);
      const to = input.to ?? undefined;
      if (to && to > addDays(ctx.today, 400)) throw new ToolError("Check at most 400 days ahead.");
      const check = await checkPlanned(db, userId, ctx.today, {
        ...(input.workouts ? { drafts: input.workouts } : {}),
        replaceDays: input.replaceDays ?? false,
        ...(input.from ? { from: input.from } : {}),
        ...(to ? { to } : {}),
      });
      return checkView(check);
    },
  });
}
