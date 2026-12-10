import { SPORTS, metricByCode } from "@supabody/shared";
import { Hono } from "hono";
import type { Db } from "../db/client.js";
import { addDays, localDateInZone } from "../ingest/time.js";
import { trainingRamp } from "../read/health.js";
import { getBestEfforts, getMetricTrends, getReadiness, getStrengthProgress, getZoneDistribution, listStrengthExercises } from "../read/training.js";
import type { AppEnv } from "./context.js";
import { readProfile } from "./profile.js";

const isDate = (value: string | undefined): value is string => Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value));
const sportOf = (value: string | undefined) => ((SPORTS as readonly string[]).includes(value ?? "") ? value : undefined);
const MAX_RANGE_DAYS = 3660;
/** Exercises shown on the progress page: the ones done most often recently. */
const STRENGTH_EXERCISES = 8;

/** Read-only computed training metrics for the web app: best efforts, zones, baselines, strength, readiness and ramp. */
export function trainingRoutes(db: Db) {
  const range = async (c: { req: { query: (name: string) => string | undefined } }, userId: string, defaultDays: number) => {
    const today = localDateInZone(new Date(), (await readProfile(db, userId)).timeZone);
    const to = isDate(c.req.query("to")) ? c.req.query("to")! : today;
    const asked = isDate(c.req.query("from")) ? c.req.query("from")! : addDays(to, -defaultDays + 1);
    const earliest = addDays(to, -MAX_RANGE_DAYS + 1);
    return { from: asked > to ? to : asked < earliest ? earliest : asked, to };
  };

  return new Hono<AppEnv>()
    .get("/best-efforts", async (c) => {
      const userId = c.get("user").id;
      const { from, to } = await range(c, userId, 90);
      return c.json({ from, to, sports: await getBestEfforts(db, userId, { from, to, sport: sportOf(c.req.query("sport")) }) });
    })
    .get("/zones", async (c) => {
      const userId = c.get("user").id;
      const bucket = c.req.query("bucket") === "month" ? "month" : "week";
      const { from, to } = await range(c, userId, bucket === "month" ? 365 : 84);
      const sport = sportOf(c.req.query("sport"));
      return c.json({ from, to, bucket, sport: sport ?? null, periods: await getZoneDistribution(db, userId, { from, to, sport, bucket }) });
    })
    .get("/metric-trends", async (c) => {
      const userId = c.get("user").id;
      const { from, to } = await range(c, userId, 90);
      const codes = (c.req.query("codes") ?? "").split(",").filter((code) => metricByCode(code)).slice(0, 12);
      const baselineDays = c.req.query("baselineDays") === "60" ? 60 : 28;
      return c.json({ from, to, recentDays: 7, baselineDays, metrics: await getMetricTrends(db, userId, codes, { to, baselineDays, seriesFrom: from }) });
    })
    .get("/strength", async (c) => {
      const userId = c.get("user").id;
      const { from, to } = await range(c, userId, 180);
      const listed = (await listStrengthExercises(db, userId, from, to)).sort((a, b) => b.sessions - a.sessions || b.lastDate.localeCompare(a.lastDate)).slice(0, STRENGTH_EXERCISES);
      const exercises = [];
      for (const exercise of listed) {
        const progress = await getStrengthProgress(db, userId, { exercise: exercise.canonicalExerciseId ?? exercise.name, from, to });
        const estimated = progress.sessions.filter((session) => session.estimatedOneRepMaxKg !== null);
        exercises.push({
          // What /api/strength/exercises/:id/progress takes to chart it.
          key: exercise.canonicalExerciseId ?? exercise.name,
          name: exercise.name,
          sessions: exercise.sessions,
          lastDate: exercise.lastDate,
          // Estimated one-rep max: the first and the latest session in the range, and the best.
          firstEstimate: estimated[0] ? { kg: estimated[0].estimatedOneRepMaxKg!, date: estimated[0].date } : null,
          latestEstimate: estimated.at(-1) ? { kg: estimated.at(-1)!.estimatedOneRepMaxKg!, date: estimated.at(-1)!.date } : null,
          best: progress.bestEstimatedOneRepMax ? { kg: progress.bestEstimatedOneRepMax.kg, date: progress.bestEstimatedOneRepMax.date, activityId: progress.bestEstimatedOneRepMax.activityId } : null,
        });
      }
      return c.json({ from, to, exercises });
    })
    .get("/readiness", async (c) => {
      const userId = c.get("user").id;
      const today = localDateInZone(new Date(), (await readProfile(db, userId)).timeZone);
      const [readiness] = await getReadiness(db, userId, today, today);
      return c.json({ today, readiness: readiness ?? null, ramp: await trainingRamp(db, userId, today) });
    });
}
