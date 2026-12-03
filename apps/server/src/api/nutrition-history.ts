import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { addDays, localDateInZone } from "../ingest/time.js";
import { getHistoryCalendar, getLibrary, searchHistory } from "../read/nutrition-history.js";
import type { AppEnv } from "./context.js";
import { readProfile } from "./profile.js";
import { daysParam, localDateParam, parseQuery } from "./query.js";

/** Longest calendar window, inclusive: a month shown as six whole weeks. */
export const CALENDAR_MAX_DAYS = 42;
const DAY_MS = 86_400_000;

const calendarQuery = z
  .object({ from: localDateParam, to: localDateParam })
  .refine((range) => range.from <= range.to, { path: ["from"], message: "from must not be after to" })
  .refine((range) => (Date.parse(range.to) - Date.parse(range.from)) / DAY_MS + 1 <= CALENDAR_MAX_DAYS, { path: ["to"], message: `at most ${CALENDAR_MAX_DAYS} days` });

const searchQuery = z.object({
  q: z.string().trim().min(2).max(100),
  days: daysParam(3650, 365),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/**
 * Read-only history for the Nutrition pages: a calendar of logged days, a search
 * over past meals and the library, and the library of saved meals and own foods.
 * There are deliberately no write routes: all of it changes only through the
 * assistant's MCP tools.
 */
export function nutritionHistoryRoutes(db: Db) {
  const settingsFor = async (userId: string) => {
    const profile = await readProfile(db, userId);
    return { today: localDateInZone(new Date(), profile.timeZone), alcohol: profile.alcoholTracking };
  };

  return new Hono<AppEnv>()
    .get("/calendar", async (c) => {
      const query = parseQuery(c, calendarQuery);
      if (!query.ok) return query.response;
      const userId = c.get("user").id;
      const { today, alcohol } = await settingsFor(userId);
      return c.json({ ...query.data, today, days: await getHistoryCalendar(db, userId, { ...query.data, today, alcohol }) });
    })
    .get("/search", async (c) => {
      const query = parseQuery(c, searchQuery);
      if (!query.ok) return query.response;
      const userId = c.get("user").id;
      const { today, alcohol } = await settingsFor(userId);
      return c.json({ today, from: addDays(today, -query.data.days), ...(await searchHistory(db, userId, { query: query.data.q, days: query.data.days, limit: query.data.limit, today, alcohol })) });
    })
    .get("/library", async (c) => {
      const userId = c.get("user").id;
      const { alcohol } = await settingsFor(userId);
      return c.json({ alcoholTracking: alcohol, ...(await getLibrary(db, userId, { alcohol })) });
    });
}
