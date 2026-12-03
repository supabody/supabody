import { and, asc, eq, gte, isNull, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { dataSources, events, menstrualCycleDetails } from "../db/schema/index.js";
import { addDays } from "../ingest/time.js";

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * Menstrual cycles that started in a date range, oldest first. `lengthDays` is counted
 * from the records themselves (the days until the same source's next cycle began), so it
 * is null for the cycle still running; `expectedLengthDays` is the provider's own figure.
 */
export async function listCycles(db: Db, userId: string, from: string, to: string) {
  const rows = await db
    .select({ startDate: events.localDate, dataSourceId: events.dataSourceId, source: dataSources.provider, details: menstrualCycleDetails })
    .from(events)
    .innerJoin(menstrualCycleDetails, eq(menstrualCycleDetails.eventId, events.id))
    .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
    // The cycle after the last one asked for is needed to know how long that one lasted.
    .where(and(eq(events.userId, userId), eq(events.category, "menstrual_cycle"), isNull(events.deletedAt), gte(events.localDate, from), lte(events.localDate, addDays(to, 120))))
    .orderBy(asc(events.localDate));
  return rows
    .map((row, index) => {
      const next = rows.slice(index + 1).find((later) => later.dataSourceId === row.dataSourceId);
      return {
        startDate: row.startDate,
        periodLengthDays: row.details.periodLengthDays,
        lengthDays: next ? daysBetween(row.startDate, next.startDate) : null,
        expectedLengthDays: row.details.predictedCycleLengthDays ?? row.details.cycleLengthDays,
        source: row.source,
      };
    })
    .filter((cycle) => cycle.startDate <= to);
}
