import { DIGEST_PERIODS, PERIOD_COUNTS, TREND_GROUPINGS } from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { addDays } from "../../ingest/time.js";
import { garminDataIn } from "../../read/attribution.js";
import { digestText, getNutritionDigest } from "../../read/nutrition-digest.js";
import { getMealPatterns, getNutritionTrends } from "../../read/nutrition-trends.js";
import { type ToolContext, ToolError, defineTool } from "../context.js";
import { ESTIMATE, localDate } from "./nutrition-shared.js";

export const WEEKLY_SUMMARY_URI = "supabody://nutrition/weekly-summary";

const COUNTING =
  "A day counts for a nutrient only when it has meals and a whole figure for it: days with nothing logged, days where the nutrient was not recorded and days where only some items carry it are left out, never read as zero, and \"daysCounted\" says how many days each average rests on. " +
  "Water counts on the days water was logged. ";
const JUDGING =
  "Each day is judged against the goals in force on that day: a target is met when reached, a limit when not passed, and energy when it lies within the budget zone (from 90% of the budget up to the budget), after exercise energy counted against intake is taken off. ";

function notFuture(ctx: ToolContext, to: string | undefined): void {
  if (to !== undefined && to > ctx.today) throw new ToolError(`to (${to}) is in the future; today is ${ctx.today} for the user. Leave "to" out for the latest figures.`);
}

/** Nutrition analytics for the assistant: trends, meal patterns, the digest of one period, and the weekly summary as a resource. */
export function registerNutritionInsights(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;
  const alcohol = ctx.profile.alcoholTracking;

  defineTool(server, ctx, z, {
    name: "get_nutrition_trends",
    title: "Get nutrition trends",
    description:
      "Nutrition over time, already worked out. For each nutrient and for water: the average per day over the last 7, 14 and 30 days with its standard deviation, how many of those days met the goal or went over it, the highest and lowest day, and how many days in a row the goal has been met; " +
      "also how many days in a row meals were logged, and the days nearest to and furthest from the energy budget. \"series\" holds the 30 daily values for a chart. " +
      "With groupBy, \"periods\" adds the average per day with meals for each calendar week (Monday to Sunday), month, quarter or year, newest first, with the goals of the time, the days judged and met per goal, and the days under half the energy budget (often a partly logged day; they stay in the average). " +
      COUNTING + JUDGING +
      "A day still running is not averaged: when \"to\" is today the figures stop at yesterday (\"completeThrough\") and \"todaySoFar\" gives today's totals. " +
      "Use it for \"how has my protein been\" or \"compare my months\"; use get_nutrition_summary for the plain totals of given days and get_nutrition_digest for a recap of one period. This describes the log; it is not advice. " + ESTIMATE,
    access: "read",
    widget: { key: "nutrition-trends", callableBy: "model_and_widget" },
    input: {
      to: localDate.optional().describe("Last local date to look at (YYYY-MM-DD). Defaults to today in the user's time zone."),
      groupBy: z.enum(TREND_GROUPINGS).optional().describe("Also return averages per calendar week, month, quarter or year."),
      count: z.number().int().min(1).max(26).optional().describe(`With groupBy: how many periods, ending with the current one. Default ${TREND_GROUPINGS.map((grouping) => `${PERIOD_COUNTS[grouping].default} ${grouping}s`).join(", ")}; at most ${TREND_GROUPINGS.map((grouping) => `${PERIOD_COUNTS[grouping].max} ${grouping}s`).join(", ")}.`),
      includeSeries: z.boolean().optional().describe("Return the daily values of the last 30 days. Default true; pass false when only the averages are needed."),
    },
    run: async (input) => {
      notFuture(ctx, input.to);
      if (input.count !== undefined && input.groupBy === undefined) throw new ToolError("count needs groupBy (week, month, quarter or year).");
      if (input.groupBy && input.count !== undefined && input.count > PERIOD_COUNTS[input.groupBy].max) {
        throw new ToolError(`At most ${PERIOD_COUNTS[input.groupBy].max} ${input.groupBy}s can be returned at once. Ask for fewer, or use an earlier "to" for older ones.`);
      }
      const trends = await getNutritionTrends(db, userId, { today: ctx.today, to: input.to, alcohol, groupBy: input.groupBy, count: input.count, includeSeries: input.includeSeries });
      const nothing = trends.metrics.every((metric) => metric.windows.every((window) => window.daysCounted === 0)) && trends.todaySoFar === null;
      return {
        ...trends,
        ...(nothing ? { note: "Nothing is logged in the 30 days up to this date. log_meal and log_water record meals and water." } : {}),
        ...(trends.periods && trends.periods.rows.length === 0 ? { periodsNote: "No meal has been logged up to this date, so there are no periods to show." } : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_meal_patterns",
    title: "Get meal patterns",
    description:
      "Eating patterns over a stretch of days (default the last 30 complete days), already worked out: how often each kind of meal is logged and at what time, mean energy per weekday, and four comparisons of days, each with the number of days behind it: " +
      "days with and without a breakfast, days with a large lunch (from 1.25 times the user's own median lunch) against other lunch days, days with a dinner logged from 20:00 local time against earlier dinners, and weekends against weekdays; plus days whose energy lies more than two standard deviations from the mean. " +
      "A comparison is made only with at least 7 days with meals and 3 days on each side; otherwise its status is \"not_enough_data\" and it carries only the day counts. Outlier days need 10 days with meals. " +
      "These are descriptions of the log: a difference between two groups of days does not show that one thing causes the other, so do not present it as cause or as advice. Today is left out while it is still running. " + ESTIMATE,
    access: "read",
    input: {
      days: z.number().int().min(7).max(365).optional().describe("How many days to look at, ending on \"to\" (default 30)."),
      to: localDate.optional().describe("Last local date to look at (YYYY-MM-DD). Defaults to yesterday, the last complete day."),
    },
    run: async (input) => {
      notFuture(ctx, input.to);
      const patterns = await getMealPatterns(db, userId, { today: ctx.today, to: input.to, days: input.days });
      return {
        ...patterns,
        ...(patterns.daysWithMeals < patterns.minDaysWithMeals
          ? { note: `Only ${patterns.daysWithMeals} of these ${patterns.calendarDays} days have meals; patterns need at least ${patterns.minDaysWithMeals}. Tell the user there is not enough data yet rather than describing a pattern.` }
          : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_nutrition_digest",
    title: "Get nutrition digest",
    description:
      "A recap of the user's eating and drinking for one period: yesterday (default), today so far, the last 7 days or the last 30 days (both end yesterday). " +
      "\"rows\" has energy, every nutrient and water against the goals: for a day the total and its status as in get_goal_progress, for a range the average per day that counts with the days judged, met and over; each with the figure of the period before and whether it is rising, falling, steady or unclear " +
      "(for today, the period before is yesterday up to the same time of day). Also: exercise energy burned and counted against intake, the weight trend (as in get_weight_trend), the day's meals or the range's logging habits (meals per day, usual meal times, the meals that supplied most energy, one line per day for a chart), " +
      "and up to three highlights taken only from what the user logged, each with a ready sentence in \"text\". " + COUNTING + JUDGING +
      "Use it for \"how did I eat this week\" or a daily or weekly nutrition recap. It is the nutrition counterpart of check_in: check_in reports what is new in training, sleep, recovery and the plan since the last call and says nothing about food; call both for a full recap. " +
      "Relay the figures as they are: do not add advice, do not suggest foods or amounts, and do not call a day or a food good or bad. " + ESTIMATE,
    access: "read",
    widget: { key: "nutrition-digest", callableBy: "model_and_widget" },
    input: { period: z.enum(DIGEST_PERIODS).optional().describe("yesterday (default), today, last_7_days or last_30_days.") },
    run: async (input) => {
      const digest = await getNutritionDigest(db, userId, { period: input.period ?? "yesterday", now: new Date(), timeZone: ctx.profile.timeZone, alcohol });
      // Weight and exercise energy may come from a Garmin device; the widget then names it.
      const garminData = (digest.weight !== null || digest.activeEnergy !== null) && (await garminDataIn(db, userId, ["weight", "active_energy"], addDays(digest.from, -90), digest.to));
      return {
        ...digest,
        ...(garminData ? { garminData } : {}),
        ...(digest.daysWithMeals === 0 ? { note: `No meal is logged ${digest.mode === "day" ? `on ${digest.from}` : `from ${digest.from} to ${digest.to}`}. Say so; do not treat it as a day without food.` } : {}),
        ...(digest.sparse ? { sparseNote: `Only ${digest.daysWithMeals} of ${digest.calendarDays} days have meals: the averages describe those days, not the whole period.` } : {}),
      };
    },
  });

  // For hosts that fetch resources by themselves. The same checks as a read tool: the user's standing consent to assistant
  // access (the data:read scope is required of every /mcp request before this code runs).
  server.registerResource(
    "nutrition-weekly-summary",
    WEEKLY_SUMMARY_URI,
    {
      title: "Weekly nutrition summary",
      description:
        "The last 7 complete days of the user's nutrition as plain text: days with meals, the average per day of energy, each nutrient and water against the goals, exercise energy, weight and highlights from the log. The same figures as get_nutrition_digest with period last_7_days. Estimates; not dietary or medical advice.",
      mimeType: "text/plain",
    },
    async (uri) => {
      if (!ctx.consents.has("assistant_access")) {
        throw new Error("AI assistant access is switched off in the user's Supabody privacy settings. Ask them to open Supabody, go to Privacy and data, and switch on \"AI assistant access\".");
      }
      try {
        const digest = await getNutritionDigest(db, userId, { period: "last_7_days", now: new Date(), timeZone: ctx.profile.timeZone, alcohol });
        return { contents: [{ uri: uri.href, mimeType: "text/plain", text: digestText(digest) }] };
      } catch (error) {
        console.error("[mcp] weekly nutrition summary failed", error);
        throw new Error("Supabody could not build the weekly nutrition summary. Try again, or call get_nutrition_digest with period last_7_days.", { cause: error });
      }
    },
  );
}
