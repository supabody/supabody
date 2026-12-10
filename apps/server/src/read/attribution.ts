import { metricByCode, sourceLabel } from "@supabody/shared";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { dailyAggregates, dataSources } from "../db/schema/index.js";

/**
 * Garmin's API brand guidelines ask that data from Garmin devices keeps its attribution wherever it
 * goes, an assistant included, and that figures derived from it say so. Every read answer for a user
 * with Garmin data carries the device names and that request; data from other sources is not Garmin's.
 */
export async function garminAttribution(ctx: { db: Db; userId: string }): Promise<{ devices: string[]; instruction: string } | null> {
  const rows = await ctx.db
    .selectDistinct({ model: dataSources.deviceModel })
    .from(dataSources)
    .where(and(eq(dataSources.userId, ctx.userId), eq(dataSources.provider, "garmin")));
  if (rows.length === 0) return null;
  const devices = [...new Set(rows.map((row) => sourceLabel("garmin", row.model)))].sort();
  return {
    devices,
    instruction:
      'Values whose source is "garmin" come from Garmin devices. Whenever you show them, or figures derived in part from them (training load, readiness, trends, summaries), credit "Garmin [device model]" (the device names are listed here; "Garmin" when the model is not known) next to them, for example "Data: Garmin Forerunner 965" or "Insights derived in part from Garmin device-sourced data". Do not credit Garmin for data from other sources.',
  };
}

/** Whether a figure shown for these metrics and local dates comes from a Garmin device, so the view must name Garmin. */
export async function garminDataIn(db: Db, userId: string, codes: readonly string[], from: string, to: string): Promise<boolean> {
  const ids = codes.flatMap((code) => metricByCode(code)?.id ?? []);
  if (ids.length === 0 || from > to) return false;
  const [row] = await db
    .select({ id: dailyAggregates.dataSourceId })
    .from(dailyAggregates)
    .innerJoin(dataSources, eq(dataSources.id, dailyAggregates.dataSourceId))
    .where(and(eq(dailyAggregates.userId, userId), eq(dataSources.provider, "garmin"), inArray(dailyAggregates.metricId, ids), gte(dailyAggregates.localDate, from), lte(dailyAggregates.localDate, to)))
    .limit(1);
  return row !== undefined;
}
