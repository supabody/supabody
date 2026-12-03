import { preferredLengthUnit, preferredWeightUnit } from "@dynadash/shared";
import { Hono } from "hono";
import type { Db } from "../db/client.js";
import { addDays, localDateInZone } from "../ingest/time.js";
import { TREND_RANGES, type TrendRange, getTapeMeasurements, getWeightTrend, presentWeightTrend } from "../read/body.js";
import { targetWeightKg } from "../read/target-weight.js";
import type { AppEnv } from "./context.js";
import { readProfile } from "./profile.js";

/**
 * Read-only body data for the Health page: the weight trend and tape
 * measurements. Readings are entered and corrected through the assistant only.
 */
export function bodyRoutes(db: Db) {
  return new Hono<AppEnv>()
    .get("/weight-trend", async (c) => {
      const userId = c.get("user").id;
      const profile = await readProfile(db, userId);
      const today = localDateInZone(new Date(), profile.timeZone);
      const asked = c.req.query("range") as TrendRange;
      const range = TREND_RANGES.includes(asked) ? asked : "90d";
      const trend = await getWeightTrend(db, userId, { range, to: today, targetKg: await targetWeightKg(db, userId, today) });
      return c.json({ ...presentWeightTrend(trend, range, true), preferredUnit: preferredWeightUnit(profile) });
    })
    .get("/measurements", async (c) => {
      const userId = c.get("user").id;
      const profile = await readProfile(db, userId);
      const to = localDateInZone(new Date(), profile.timeZone);
      const from = addDays(to, -364);
      return c.json({ from, to, unit: "cm", preferredUnit: preferredLengthUnit(profile), sites: await getTapeMeasurements(db, userId, from, to) });
    });
}
