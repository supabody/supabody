import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { addDays } from "../../ingest/time.js";
import { estimateRaceRange } from "../../metrics/race.js";
import { criticalSpeed, paceText, runningBase } from "../../metrics/running-base.js";
import { thresholdsOn } from "../../ingest/writer.js";
import { type PlanCheck, checkPlanned } from "../../planning/check.js";
import { listGoals } from "../../planning/store.js";
import { getThresholdSuggestions } from "../../read/training.js";
import { listRuns, raceEfforts } from "../../read/running.js";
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
        ? "Nothing the research flags."
        : `${check.flags.length} flag(s): ${strong} strong, ${warn} warn, ${check.flags.length - strong - warn} note. Each gives the finding behind it; weigh them with what you know about the runner.`,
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
      "race equivalents (a time and pace range for 5 km, 10 km, half and full marathon from the same efforts), the threshold pace on record or one suggested from recent bests, and the training profile the user gave (set_training_profile), whose currentRace counts as an effort. " +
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
      raceEquivalents: z.array(z.looseObject({ distanceM: z.number(), timeS: z.object({ fast: z.number(), slow: z.number() }), perKm: z.string() })),
      threshold: z.looseObject({ paceMps: z.number().nullable(), perKm: z.string().nullable(), suggestion: z.looseObject({ paceMps: z.number(), perKm: z.string(), reason: z.string() }).nullable() }),
      profile: z.looseObject({}).nullable(),
    },
    run: async () => {
      const runs = await listRuns(db, userId, addDays(ctx.today, -7 * 12 - 6), ctx.today);
      const base = runningBase(runs, ctx.today);
      const { bests, efforts, profile: profileRow } = await raceEfforts(db, userId, ctx.today);
      const cs = criticalSpeed(bests);
      const goals = (await listGoals(db, userId, ctx.today)).filter((goal) => goal.sport === "running" && goal.distanceM);
      const settings = await thresholdsOn(db, userId, ctx.today);
      const suggestion = (await getThresholdSuggestions(db, userId, ctx.today)).find((candidate) => candidate.field === "thresholdPaceMps");
      const weekly = base.recent.weeklyDistanceM || null;
      const perKm = (distanceM: number, timeS: number) => paceText(distanceM / timeS);
      const raceEquivalents = [5000, 10_000, 21_097.5, 42_195].flatMap((distanceM) => {
        const range = estimateRaceRange(distanceM, efforts, weekly);
        return range ? [{ distanceM, timeS: { fast: range.fastS, slow: range.slowS }, perKm: `${perKm(distanceM, range.slowS)}–${perKm(distanceM, range.fastS)} /km` }] : [];
      });
      const threshold = {
        paceMps: settings.thresholdPaceMps ?? null,
        perKm: settings.thresholdPaceMps ? `${paceText(settings.thresholdPaceMps)} /km` : null,
        suggestion: suggestion ? { paceMps: suggestion.suggested, perKm: `${paceText(suggestion.suggested)} /km`, reason: suggestion.reason } : null,
      };
      return {
        today: ctx.today,
        ...base,
        bestEfforts: bests.map((effort) => ({ distanceM: effort.distanceM, timeS: effort.timeS, date: effort.date, activityId: effort.activityId })),
        criticalSpeed: cs,
        goals: goals.map((goal) => {
          const range = estimateRaceRange(goal.distanceM!, efforts, weekly);
          return {
            id: goal.id,
            name: goal.name,
            date: goal.date,
            daysAway: goal.daysAway,
            distanceM: goal.distanceM,
            targetTimeS: goal.targetTimeS,
            course: goal.course,
            estimatedRangeS: range ? { fast: range.fastS, slow: range.slowS } : null,
            ...(range ? { estimateNote: range.note } : { estimateNote: "No recent best efforts of 1 km or more, and no current race time in the training profile, to estimate from." }),
          };
        }),
        raceEquivalents,
        threshold,
        profile: profileRow ? { ...profileRow.profile, updatedAt: profileRow.updatedAt.toISOString() } : null,
        ...(runs.length === 0 ? { note: "No runs recorded in the last 12 weeks. Ask the user what running they do now before planning." } : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "check_planned_workouts",
    title: "Summarise and check planned workouts",
    description:
      "Works out the numbers of a draft or of what is planned, and saves nothing. Pass workouts (the same shape as plan_workouts, with replaceDays as there) for a draft, or from and to for what is planned. " +
      "Per week: workouts, runs, running distance and its change on the week before (done runs included), time, training stress, hard sessions, share of easy time, the longest run against the longest of the 30 days before it, and fitness at the end of the week. " +
      "Flags only what strong research speaks to, each with the finding and a source key: a single run more than 10 % longer than the longest of the 30 days before, and the taper before a half or full marathon of A priority; plus days that do not fit the week the user described. " +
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
      weeks: z.array(z.looseObject({ weekStart: z.string(), runs: z.number(), runDistanceM: z.number(), load: z.number(), hardSessions: z.number(), easyShare: z.number().nullable(), longestRunM: z.number(), longestBeforeM: z.number(), runDistanceChange: z.number().nullable(), fitnessEnd: z.number() })),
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
