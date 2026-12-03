import { type MetricType, metricByCode, metricById } from "@supabody/shared";
import { and, desc, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { dailyAggregates, dailyLoad, dataSources, events, scores, sleepDetails } from "../db/schema/index.js";
import { addDays } from "../ingest/time.js";
import { providerRanks } from "../ingest/writer.js";
import { rampRate } from "../metrics/load.js";

export interface DailyMetricValue {
  date: string;
  /** The day's headline value: the total for cumulative metrics, the last reading for body metrics, the average otherwise. */
  value: number;
  min: number | null;
  max: number | null;
  avg: number | null;
  readings: number | null;
  source: string;
}

function headline(type: MetricType, row: typeof dailyAggregates.$inferSelect): number | null {
  if (type.kind === "cumulative") return row.sum ?? row.last ?? row.avg;
  // The last answer of the day counts: a second check-in corrects the first.
  if (type.category === "body" || type.category === "fitness" || type.category === "wellbeing") return row.last ?? row.avg;
  return row.avg ?? row.last;
}

/**
 * Per-day values of the given metrics. When several sources report a metric on
 * the same day, the best-ranked source wins; within a source, the provider's own
 * daily figure is preferred over Supabody's roll-up of its samples.
 */
export async function getDailyMetrics(db: Db, userId: string, codes: string[], from: string, to: string): Promise<Record<string, DailyMetricValue[]>> {
  const types = codes.flatMap((code) => metricByCode(code) ?? []);
  const result: Record<string, DailyMetricValue[]> = Object.fromEntries(types.map((type) => [type.code, []]));
  if (types.length === 0) return result;
  const rows = await db
    .select({ aggregate: dailyAggregates, provider: dataSources.provider })
    .from(dailyAggregates)
    .innerJoin(dataSources, eq(dataSources.id, dailyAggregates.dataSourceId))
    .where(
      and(
        eq(dailyAggregates.userId, userId),
        inArray(dailyAggregates.metricId, types.map((type) => type.id)),
        gte(dailyAggregates.localDate, from),
        lte(dailyAggregates.localDate, to),
      ),
    );
  const rank = await providerRanks(db, userId);
  const best = new Map<string, (typeof rows)[number]>();
  const order = (row: (typeof rows)[number]) => rank(row.provider) * 2 + (row.aggregate.computedBy === "provider" ? 0 : 1);
  for (const row of rows) {
    const key = `${row.aggregate.metricId}|${row.aggregate.localDate}`;
    const current = best.get(key);
    if (!current || order(row) < order(current)) best.set(key, row);
  }
  for (const row of best.values()) {
    const type = metricById(row.aggregate.metricId)!;
    const value = headline(type, row.aggregate);
    if (value === null) continue;
    result[type.code]!.push({
      date: row.aggregate.localDate,
      value: Number(value.toFixed(2)),
      min: row.aggregate.min,
      max: row.aggregate.max,
      avg: row.aggregate.avg === null ? null : Number(row.aggregate.avg.toFixed(2)),
      readings: row.aggregate.count,
      source: row.provider,
    });
  }
  for (const values of Object.values(result)) values.sort((a, b) => a.date.localeCompare(b.date));
  return result;
}

/** Nights (and naps) by wake-up date, one per night from the best-ranked source. */
export async function getSleep(db: Db, userId: string, from: string, to: string, options: { includeStages?: boolean } = {}) {
  const rows = await db
    .select({ event: events, details: sleepDetails, provider: dataSources.provider })
    .from(events)
    .innerJoin(sleepDetails, eq(sleepDetails.eventId, events.id))
    .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
    .where(and(eq(events.userId, userId), eq(events.category, "sleep"), isNull(events.deletedAt), gte(events.localDate, from), lte(events.localDate, to)))
    .orderBy(events.startAt);
  const scoreRows = await db
    .select()
    .from(scores)
    .where(and(eq(scores.userId, userId), eq(scores.kind, "sleep"), gte(scores.localDate, from), lte(scores.localDate, to)));
  const scoreByEvent = new Map(scoreRows.flatMap((score) => (score.eventId ? [[score.eventId, score.value] as const] : [])));
  const rank = await providerRanks(db, userId);
  // Per night keep only the best-ranked source's main sleep; naps are kept from that same source.
  const bestProvider = new Map<string, string>();
  for (const row of rows) {
    const current = bestProvider.get(row.event.localDate);
    if (!current || rank(row.provider) < rank(current)) bestProvider.set(row.event.localDate, row.provider);
  }
  return rows
    .filter((row) => bestProvider.get(row.event.localDate) === row.provider)
    .map(({ event, details, provider }) => ({
      id: event.id,
      date: event.localDate,
      startAt: event.startAt.toISOString(),
      endAt: event.endAt.toISOString(),
      utcOffsetSeconds: event.utcOffsetSeconds,
      isNap: details.isNap,
      inBedS: details.inBedS,
      asleepS: details.asleepS,
      deepS: details.deepS,
      lightS: details.lightS,
      remS: details.remS,
      awakeS: details.awakeS,
      efficiencyPct: details.efficiencyPct,
      score: scoreByEvent.get(event.id) ?? null,
      source: provider,
      ...(options.includeStages ? { stages: details.stages } : {}),
    }));
}

export async function getScores(db: Db, userId: string, from: string, to: string) {
  const rows = await db
    .select({ score: scores, provider: dataSources.provider })
    .from(scores)
    .innerJoin(dataSources, eq(dataSources.id, scores.dataSourceId))
    .where(and(eq(scores.userId, userId), gte(scores.localDate, from), lte(scores.localDate, to)))
    .orderBy(scores.localDate);
  return rows.map(({ score, provider }) => ({
    date: score.localDate,
    kind: score.kind,
    value: score.value,
    scaleMax: score.scaleMax,
    qualifier: score.qualifier,
    source: provider,
  }));
}

/** Training load per day: stress, fitness (CTL), fatigue (ATL) and form (TSB). */
export async function getTrainingLoad(db: Db, userId: string, from: string, to: string) {
  const rows = await db
    .select()
    .from(dailyLoad)
    .where(and(eq(dailyLoad.userId, userId), gte(dailyLoad.localDate, from), lte(dailyLoad.localDate, to)))
    .orderBy(dailyLoad.localDate);
  return rows.map((row) => ({
    date: row.localDate,
    trainingStress: Number(row.trainingStress.toFixed(1)),
    fitness: Number(row.ctl.toFixed(1)),
    fatigue: Number(row.atl.toFixed(1)),
    form: Number(row.tsb.toFixed(1)),
  }));
}

/** Change in fitness over the seven days up to `to`, with a plain reading (see rampRate). */
export async function trainingRamp(db: Db, userId: string, to: string) {
  const rows = await db
    .select({ localDate: dailyLoad.localDate, ctl: dailyLoad.ctl })
    .from(dailyLoad)
    .where(and(eq(dailyLoad.userId, userId), gte(dailyLoad.localDate, addDays(to, -7)), lte(dailyLoad.localDate, to)))
    .orderBy(dailyLoad.localDate);
  return rampRate(rows);
}

export async function latestTrainingLoad(db: Db, userId: string) {
  const [row] = await db.select().from(dailyLoad).where(eq(dailyLoad.userId, userId)).orderBy(desc(dailyLoad.localDate)).limit(1);
  return row ? { date: row.localDate, fitness: Number(row.ctl.toFixed(1)), fatigue: Number(row.atl.toFixed(1)), form: Number(row.tsb.toFixed(1)) } : null;
}
