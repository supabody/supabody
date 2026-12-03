import { TREND_GROUPINGS, type TrendGrouping } from "@supabody/shared";
import { Hono } from "hono";
import type { Db } from "../db/client.js";
import { localDateInZone } from "../ingest/time.js";
import { getMealPatterns, getNutritionTrends } from "../read/nutrition-trends.js";
import type { AppEnv } from "./context.js";
import { readProfile } from "./profile.js";

/**
 * Read-only nutrition analytics for the dashboard: the same figures the assistant's
 * get_nutrition_trends and get_meal_patterns tools return. Alcohol is left out by the
 * read functions while alcohol tracking is off.
 */
export function nutritionInsightRoutes(db: Db) {
  const settingsFor = async (userId: string) => {
    const profile = await readProfile(db, userId);
    return { today: localDateInZone(new Date(), profile.timeZone), alcohol: profile.alcoholTracking };
  };

  return new Hono<AppEnv>()
    .get("/trends", async (c) => {
      const userId = c.get("user").id;
      const asked = c.req.query("groupBy");
      if (asked !== undefined && !(TREND_GROUPINGS as readonly string[]).includes(asked)) return c.json({ error: "invalid_group_by" }, 400);
      const { today, alcohol } = await settingsFor(userId);
      return c.json(await getNutritionTrends(db, userId, { today, alcohol, groupBy: asked as TrendGrouping | undefined }));
    })
    .get("/patterns", async (c) => {
      const userId = c.get("user").id;
      const { today } = await settingsFor(userId);
      return c.json(await getMealPatterns(db, userId, { today }));
    });
}
