import { TAPE_SITES, metricByCode, preferredLengthUnit, preferredWeightUnit } from "@dynadash/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { addDays, localDateInZone } from "../ingest/time.js";
import { activityCreditOn, getActiveEnergy, getActivityCreditHistory, listMeasurements } from "../read/body.js";
import { getDailyMetrics } from "../read/health.js";
import type { AppEnv } from "./context.js";
import { readProfile } from "./profile.js";
import { daysParam, parseQuery } from "./query.js";

/** Most single weight readings returned; the newest are kept. */
export const WEIGHT_READINGS_MAX = 500;
const round = (value: number, digits: number) => Number(value.toFixed(digits));

/**
 * Read-only body history for the Body page: each tape-measurement site over time,
 * single weight readings, and active energy with the activity-credit setting.
 * Readings and the setting change only through the assistant's MCP tools.
 */
export function bodyHistoryRoutes(db: Db) {
  const windowFor = async (userId: string, days: number) => {
    const profile = await readProfile(db, userId);
    const to = localDateInZone(new Date(), profile.timeZone);
    return { profile, from: addDays(to, -(days - 1)), to };
  };

  return new Hono<AppEnv>()
    .get("/tape", async (c) => {
      const query = parseQuery(c, z.object({ days: daysParam(3660, 365) }));
      if (!query.ok) return query.response;
      const userId = c.get("user").id;
      const { profile, from, to } = await windowFor(userId, query.data.days);
      const days = await getDailyMetrics(db, userId, [...TAPE_SITES], from, to);
      // Sites never measured in the window are absent, not empty rows.
      const sites = TAPE_SITES.flatMap((code) => {
        const values = days[code] ?? [];
        return values.length ? [{ code, label: metricByCode(code)!.label, entries: values.map((value) => ({ date: value.date, cm: round(value.value, 1) })) }] : [];
      });
      return c.json({ from, to, unit: "cm", preferredUnit: preferredLengthUnit(profile), sites });
    })
    .get("/weights", async (c) => {
      const query = parseQuery(c, z.object({ days: daysParam(366, 90) }));
      if (!query.ok) return query.response;
      const userId = c.get("user").id;
      const { profile, from, to } = await windowFor(userId, query.data.days);
      const { entries } = await listMeasurements(db, userId, ["weight"], from, to, { limit: 20_000 });
      const newest = entries.slice(-WEIGHT_READINGS_MAX).reverse();
      return c.json({
        from,
        to,
        unit: "kg",
        preferredUnit: preferredWeightUnit(profile),
        truncated: entries.length > newest.length,
        readings: newest.map((entry) => ({ date: entry.date, localTime: entry.localTime, kg: round(entry.value, 2), note: entry.note, source: entry.source })),
      });
    })
    .get("/active-energy", async (c) => {
      const query = parseQuery(c, z.object({ days: daysParam(92, 30) }));
      if (!query.ok) return query.response;
      const userId = c.get("user").id;
      const { from, to } = await windowFor(userId, query.data.days);
      const [days, credit] = await Promise.all([getActiveEnergy(db, userId, from, to), getActivityCreditHistory(db, userId)]);
      return c.json({
        from,
        to,
        // The share of active energy that counts against intake today, and since when; a null date means it was never set and the default applies.
        activityCredit: { percent: activityCreditOn(credit, to), since: credit.find((setting) => setting.effectiveFrom <= to)?.effectiveFrom ?? null },
        days: days.map((day) => ({ date: day.date, burnedKcal: day.burnedKcal, countedKcal: day.countedKcal, creditPercent: day.creditPercent, source: day.source })),
      });
    });
}
