import { METRIC_TYPES, metricByCode } from "@supabody/shared";
import { Hono } from "hono";
import { getAthleteSettings } from "../athlete.js";
import type { Db } from "../db/client.js";
import { addDays, localDateInZone } from "../ingest/time.js";
import { countBySport, getActivity, getActivityStreams, listActivities } from "../read/activities.js";
import { getDailyMetrics, getScores, getSleep, getTrainingLoad } from "../read/health.js";
import { garminAttribution } from "../read/attribution.js";
import type { AppEnv } from "./context.js";
import { readProfile } from "./profile.js";

const isDate = (value: string | undefined): value is string => Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value));
const isUuid = (value: string) => /^[0-9a-f-]{36}$/i.test(value);

/**
 * Read-only data for the dashboard. There are deliberately no write routes here:
 * health and activity data changes only through provider sync, file import and
 * the assistant's MCP tools.
 */
export function dataRoutes(db: Db) {
  const range = async (c: { req: { query: (name: string) => string | undefined } }, userId: string, defaultDays: number) => {
    const today = localDateInZone(new Date(), (await readProfile(db, userId)).timeZone);
    const to = isDate(c.req.query("to")) ? c.req.query("to")! : today;
    const from = isDate(c.req.query("from")) ? c.req.query("from")! : addDays(to, -defaultDays + 1);
    return { from, to, today };
  };

  return new Hono<AppEnv>()
    .get("/activities", async (c) => {
      const userId = c.get("user").id;
      const from = c.req.query("from");
      const to = c.req.query("to");
      return c.json(
        await listActivities(db, userId, {
          from: isDate(from) ? from : undefined,
          to: isDate(to) ? to : undefined,
          sport: c.req.query("sport") || undefined,
          limit: Number(c.req.query("limit")) || 50,
          offset: Number(c.req.query("offset")) || 0,
        }),
      );
    })
    .get("/activities/:id", async (c) => {
      const id = c.req.param("id");
      const activity = isUuid(id) ? await getActivity(db, c.get("user").id, id) : null;
      return activity ? c.json(activity) : c.json({ error: "not_found" }, 404);
    })
    .get("/activities/:id/streams", async (c) => {
      const id = c.req.param("id");
      const streams = isUuid(id) ? await getActivityStreams(db, c.get("user").id, id, { maxPoints: Number(c.req.query("maxPoints")) || 600 }) : null;
      return streams ? c.json(streams) : c.json({ error: "not_found" }, 404);
    })
    .get("/training-load", async (c) => {
      const userId = c.get("user").id;
      const { from, to } = await range(c, userId, 120);
      return c.json({ from, to, days: await getTrainingLoad(db, userId, from, to), bySport: await countBySport(db, userId, from, to) });
    })
    .get("/metrics", async (c) => {
      const userId = c.get("user").id;
      const { from, to } = await range(c, userId, 90);
      const codes = (c.req.query("codes") ?? "").split(",").filter((code) => metricByCode(code));
      return c.json({ from, to, metrics: await getDailyMetrics(db, userId, codes, from, to) });
    })
    .get("/metric-types", (c) => c.json({ metricTypes: METRIC_TYPES }))
    // The user's Garmin devices, for the "Garmin [device model]" line on every view of their data.
    .get("/attribution", async (c) => c.json({ garmin: (await garminAttribution({ db, userId: c.get("user").id }))?.devices ?? null }))
    .get("/sleep", async (c) => {
      const userId = c.get("user").id;
      const { from, to } = await range(c, userId, 30);
      return c.json({ from, to, nights: await getSleep(db, userId, from, to), scores: await getScores(db, userId, from, to) });
    })
    .get("/athlete-settings", async (c) => {
      const userId = c.get("user").id;
      const { today } = await range(c, userId, 1);
      return c.json(await getAthleteSettings(db, userId, today));
    });
}
