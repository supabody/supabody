import { CLINICAL_METRIC_CODES, SPORTS, metricByCode } from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getBestEfforts, getMetricTrends, getReadiness, getStrengthProgress, getZoneDistribution, listStrengthExercises } from "../../read/training.js";
import { type ToolContext, ToolError, dateRange, defineTool } from "../context.js";

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const fromDate = localDate.optional().describe("First local date to include (YYYY-MM-DD).");
const toDate = localDate.optional().describe("Last local date to include (YYYY-MM-DD). Defaults to today in the user's time zone.");

const DEFAULT_TREND_METRICS = ["resting_heart_rate", "hrv_rmssd", "sleep_duration", "weight"];

/** Read tools for computed training metrics: best efforts, zone distribution, metric baselines and strength progress. */
export function registerTrainingReadTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "get_best_efforts",
    title: "Get best efforts (power and pace curves)",
    description:
      "Returns the user's best efforts over a date range, per sport: the highest average power held for 5 s up to 2 h (power curve, watts) and the fastest time over 400 m up to the marathon (pace curve, seconds, with speed in m/s). " +
      "Each best names the activity and date it came from. Bests are measured over continuous clock time, so a pause counts as standing still. Only workouts with recorded streams count. Defaults to the last 90 days. " +
      "One workout's own bests are in get_activity (bestEfforts).",
    access: "read",
    input: {
      sport: z.enum(SPORTS).optional().describe("Only this sport, e.g. cycling or running. Leave out for every sport with best efforts."),
      from: fromDate,
      to: toDate,
    },
    run: async (input) => {
      const range = dateRange(ctx, input.from, input.to, 90, 3660);
      const sports = await getBestEfforts(db, userId, { ...range, sport: input.sport });
      return { ...range, sports, ...(sports.length === 0 ? { note: "No workouts with recorded power, distance or speed in this range." } : {}) };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_zone_distribution",
    title: "Get time in zones per week or month",
    description:
      "Returns the seconds spent in each heart-rate zone and each power zone, summed per week (starting Monday) or per month, lowest zone first. Use it to see how training intensity is spread over time. " +
      "Zones come from the thresholds in force on each workout's day (get_athlete_settings). A period where no workout has zone data shows null, not zero; periods without workouts are left out. Defaults to the last 12 weeks.",
    access: "read",
    input: {
      bucket: z.enum(["week", "month"]).optional().describe("Sum per week (default) or per month."),
      sport: z.enum(SPORTS).optional().describe("Only this sport. Leave out for all sports together."),
      from: fromDate,
      to: toDate,
    },
    run: async (input) => {
      const bucket = input.bucket ?? "week";
      const range = dateRange(ctx, input.from, input.to, 84, 1100);
      const periods = await getZoneDistribution(db, userId, { ...range, sport: input.sport, bucket });
      return { ...range, bucket, sport: input.sport ?? null, periods: periods.filter((period) => period.activities > 0) };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_metric_trends",
    title: "Get metric trends against the user's baseline",
    description:
      "Compares the user's recent days with their own earlier days for daily metrics such as resting_heart_rate, hrv_rmssd, sleep_duration, weight or steps. For each metric: the latest value, the average of the last 7 days, " +
      "the baseline (average of the 28 or 60 days before those 7), the usual range (baseline plus and minus one standard deviation), the difference, and a status: within_usual_range, above_usual_range, below_usual_range or not_enough_data. " +
      "Days without a reading are skipped, never counted as zero; the counts of days with data are included. This describes a change from the user's own usual values. It is not a judgement of whether a value is healthy.",
    access: "read",
    input: {
      metrics: z.array(z.string()).min(1).max(12).optional().describe(`Metric codes from list_metric_types. Default: ${DEFAULT_TREND_METRICS.join(", ")}.`),
      date: localDate.optional().describe("Compare as of this local date (YYYY-MM-DD). Defaults to today."),
      baselineDays: z.union([z.literal(28), z.literal(60)]).optional().describe("Length of the baseline in days: 28 (default) or 60."),
    },
    run: async (input) => {
      const codes = input.metrics ?? DEFAULT_TREND_METRICS;
      const unknown = codes.filter((code) => !metricByCode(code));
      if (unknown.length) throw new ToolError(`Unknown metric code(s): ${unknown.join(", ")}. Call list_metric_types for valid codes.`);
      const clinical = codes.filter((code) => CLINICAL_METRIC_CODES.has(code));
      if (clinical.length) throw new ToolError(`Trends are not offered for clinical readings (${clinical.join(", ")}). Use get_daily_metrics to read the values themselves.`);
      const to = input.date ?? ctx.today;
      if (to > ctx.today) throw new ToolError(`date (${to}) is in the future; today is ${ctx.today} for the user.`);
      const baselineDays = input.baselineDays ?? 28;
      return { date: to, recentDays: 7, baselineDays, metrics: await getMetricTrends(db, userId, codes, { to, baselineDays }) };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_strength_progress",
    title: "Get strength progress for an exercise",
    description:
      "Shows how one strength exercise has developed. Per workout: the best set, the estimated one-repetition maximum (Epley formula: weight × (1 + reps / 30), from sets of 1 to 12 repetitions with an external load), " +
      "the volume (weight × repetitions over work sets), total and maximum repetitions, and the longest timed set. Warm-up sets are left out. Weights are in kilograms. " +
      "Call it without an exercise to list the exercises the user has logged, with the name or id to pass. Pass exercises (up to 10) to compare several in one call. Defaults to the last 180 days.",
    access: "read",
    input: {
      exercise: z.string().min(1).max(120).optional().describe("Exercise name (any letter case) or canonical exercise id, as listed by this tool when called without one."),
      exercises: z.array(z.string().min(1).max(120)).min(1).max(10).optional().describe("Several exercise names or ids at once, e.g. the main lifts."),
      from: fromDate,
      to: toDate,
    },
    run: async (input) => {
      const range = dateRange(ctx, input.from, input.to, 180, 3660);
      if (input.exercises) {
        const results = [];
        for (const exercise of input.exercises) {
          const progress = await getStrengthProgress(db, userId, { exercise, ...range });
          results.push(progress.exercise ? { asked: exercise, ...progress } : { asked: exercise, found: false });
        }
        return { ...range, exercises: results };
      }
      if (!input.exercise) return { ...range, exercises: await listStrengthExercises(db, userId, range.from, range.to) };
      const progress = await getStrengthProgress(db, userId, { exercise: input.exercise, ...range });
      if (!progress.exercise) throw new ToolError(`No "${input.exercise}" sets between ${range.from} and ${range.to}. Call get_strength_progress without an exercise to list the exercises on record, or widen the dates.`);
      return { ...range, ...progress };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_readiness",
    title: "Get daily readiness",
    description:
      "How recovered the user looks each day, for deciding how hard to train: status ready, normal, take_it_easy or not_enough_data, with up to three plain reasons. " +
      "It compares HRV and resting heart rate over the last three days, and last night's sleep, with the user's own usual range over the 28 days before, and looks at form (fitness minus fatigue). " +
      "signals has the values behind it. It is about training recovery, not health: report it in those words, never as a diagnosis. Defaults to today only.",
    access: "read",
    input: { from: fromDate, to: toDate },
    run: async (input) => {
      const range = dateRange(ctx, input.from ?? input.to ?? ctx.today, input.to, 1, 31);
      return { ...range, days: await getReadiness(db, userId, range.from, range.to) };
    },
  });

}
