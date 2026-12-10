import { sourceLabel } from "@supabody/shared";
import { metricById } from "@supabody/shared";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  athleteSettings, auditLog, connections, dailyAggregates, dataSources, events, notes, oauthClients, oauthConsents, menstrualCycleDetails, rawPayloads, samples, scores, sleepDetails,
  sourcePriorities, syncRuns, workoutDetails, workoutLaps, workoutStreams,
} from "../db/schema/index.js";
import { decodeChannel } from "../ingest/streams.js";
import { exportUserData } from "./account.js";
import { nutritionExport } from "./nutrition.js";
import { trainingExport } from "./export-training.js";
import { exportPlanning } from "../planning/export.js";
import { getActivityCreditHistory } from "../read/body.js";
import { appleHealthExport } from "../providers/apple-health/store.js";

const PAGE = 5000;

/**
 * The full export (GDPR Art. 15 and 20) as a stream of JSON, so years of
 * second-by-second recordings never have to fit in memory. It holds every
 * user-owned table; credentials are left out. Every new user-owned table must
 * be added here or to exportUserData.
 */
export function exportStream(db: Db, userId: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  async function* parts(): AsyncGenerator<string> {
    const base = await exportUserData(db, userId);
    yield `{${Object.entries(base).map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(",")}`;

    const sources = await db.select().from(dataSources).where(eq(dataSources.userId, userId));
    // Every record names its source beside the id, so a file or a line taken out of the export still
    // says where the data came from ("Garmin Forerunner 965"), as Garmin's brand guidelines ask.
    const labels = new Map(sources.map((source) => [source.id, sourceLabel(source.provider, source.deviceModel)]));
    const attributed = (row: unknown): unknown => {
      if (!row || typeof row !== "object" || Array.isArray(row) || !("dataSourceId" in row)) return row;
      const entries = Object.entries(row);
      const at = entries.findIndex(([key]) => key === "dataSourceId");
      const id = (row as { dataSourceId: unknown }).dataSourceId;
      entries.splice(at + 1, 0, ["dataSource", typeof id === "string" ? (labels.get(id) ?? null) : null]);
      return Object.fromEntries(entries);
    };
    const section = (name: string, rows: unknown) => `,${JSON.stringify(name)}:${JSON.stringify(Array.isArray(rows) ? rows.map(attributed) : rows)}`;
    yield section("dataSources", sources.map(({ userId: _owner, ...source }) => ({ ...source, label: sourceLabel(source.provider, source.deviceModel) })));
    const links = await db.select().from(connections).where(eq(connections.userId, userId));
    // Keys and tokens are secrets, not personal data to hand out, so they stay out of the export.
    yield section("connections", links.map(({ userId: _owner, credentials: _credentials, ...link }) => link));
    const grants = await db
      .select({ assistant: oauthClients.name, clientId: oauthConsents.clientId, scopes: oauthConsents.scopes, createdAt: oauthConsents.createdAt, updatedAt: oauthConsents.updatedAt })
      .from(oauthConsents)
      .leftJoin(oauthClients, eq(oauthClients.clientId, oauthConsents.clientId))
      .where(eq(oauthConsents.userId, userId));
    yield section("syncRuns", (await db.select().from(syncRuns).where(eq(syncRuns.userId, userId)).orderBy(asc(syncRuns.startedAt))).map(({ userId: _owner, ...row }) => row));
    yield section("assistantGrants", grants);
    yield section("athleteSettings", (await db.select().from(athleteSettings).where(eq(athleteSettings.userId, userId)).orderBy(asc(athleteSettings.effectiveFrom))).map(({ userId: _owner, ...row }) => row));
    yield section("sourcePriorities", (await db.select().from(sourcePriorities).where(eq(sourcePriorities.userId, userId))).map(({ userId: _owner, ...row }) => row));
    yield section("activityCredit", await getActivityCreditHistory(db, userId));
    yield section("notes", (await db.select().from(notes).where(eq(notes.userId, userId)).orderBy(asc(notes.createdAt))).map(({ userId: _owner, ...row }) => row));
    yield section("assistantChanges", (await db.select().from(auditLog).where(eq(auditLog.userId, userId)).orderBy(asc(auditLog.id))).map(({ userId: _owner, ...row }) => row));
    yield section("scores", (await db.select().from(scores).where(eq(scores.userId, userId)).orderBy(asc(scores.localDate))).map(({ userId: _owner, ...row }) => row));
    // Original files are listed, not embedded: their content is what the workouts below were read from.
    const payloads = await db
      .select({ id: rawPayloads.id, provider: rawPayloads.provider, kind: rawPayloads.kind, filename: rawPayloads.filename, contentHash: rawPayloads.contentHash, status: rawPayloads.status, receivedAt: rawPayloads.receivedAt, json: sql<unknown>`case when ${rawPayloads.file} is null then ${rawPayloads.json} end` })
      .from(rawPayloads)
      .where(eq(rawPayloads.userId, userId))
      .orderBy(asc(rawPayloads.receivedAt));
    yield section("receivedPayloads", payloads);

    for (const [name, rows] of Object.entries(await nutritionExport(db, userId))) yield section(name, rows);

    for (const [name, rows] of Object.entries(await trainingExport(db, userId))) yield section(name, rows);
    for (const [name, rows] of Object.entries(await exportPlanning(db, userId))) yield section(name, rows);
    for (const [name, rows] of Object.entries(await appleHealthExport(db, userId))) yield section(name, rows);

    yield `,"workouts":[`;
    const workouts = await db
      .select({ event: events, details: workoutDetails })
      .from(events)
      .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
      .where(and(eq(events.userId, userId), eq(events.category, "workout")))
      .orderBy(asc(events.startAt));
    for (const [index, { event, details }] of workouts.entries()) {
      const { userId: _owner, ...eventFields } = event;
      const { eventId: _eventId, ...detailFields } = details;
      const laps = await db.select().from(workoutLaps).where(eq(workoutLaps.eventId, event.id)).orderBy(asc(workoutLaps.index));
      const channels = await db.select().from(workoutStreams).where(eq(workoutStreams.eventId, event.id));
      const streams = Object.fromEntries(channels.map((channel) => [channel.channel, Array.from(decodeChannel(channel.data), (value) => (Number.isNaN(value) ? null : value))]));
      yield `${index ? "," : ""}${JSON.stringify({ ...(attributed(eventFields) as object), ...detailFields, laps: laps.map(({ eventId: _lapEvent, ...lap }) => lap), streams })}`;
    }
    yield `]`;

    const nights = await db
      .select({ event: events, details: sleepDetails })
      .from(events)
      .innerJoin(sleepDetails, eq(sleepDetails.eventId, events.id))
      .where(and(eq(events.userId, userId), eq(events.category, "sleep")))
      .orderBy(asc(events.startAt));
    yield section("sleep", nights.map(({ event: { userId: _owner, ...event }, details: { eventId: _eventId, ...details } }) => ({ ...event, ...details })));

    const cycles = await db
      .select({ event: events, details: menstrualCycleDetails })
      .from(events)
      .innerJoin(menstrualCycleDetails, eq(menstrualCycleDetails.eventId, events.id))
      .where(and(eq(events.userId, userId), eq(events.category, "menstrual_cycle")))
      .orderBy(asc(events.startAt));
    yield section("menstrualCycles", cycles.map(({ event: { userId: _owner, ...event }, details: { eventId: _eventId, ...details } }) => ({ ...event, ...details })));

    const code = (metricId: number) => metricById(metricId)?.code ?? String(metricId);
    yield `,"dailyValues":[`;
    let first = true;
    for (let offset = 0; ; offset += PAGE) {
      const rows = await db.select().from(dailyAggregates).where(eq(dailyAggregates.userId, userId)).orderBy(asc(dailyAggregates.localDate), asc(dailyAggregates.metricId), asc(dailyAggregates.dataSourceId), asc(dailyAggregates.computedBy)).limit(PAGE).offset(offset);
      for (const { userId: _owner, metricId, ...row } of rows) {
        yield `${first ? "" : ","}${JSON.stringify(attributed({ metric: code(metricId), ...row }))}`;
        first = false;
      }
      if (rows.length < PAGE) break;
    }
    yield `],"samples":[`;
    first = true;
    let after = new Date(0);
    for (;;) {
      // Paged by time rather than offset: this table can hold millions of rows.
      const rows = await db.select().from(samples).where(and(eq(samples.userId, userId), gt(samples.recordedAt, after))).orderBy(asc(samples.recordedAt)).limit(PAGE);
      const last = rows.at(-1);
      if (!last) break;
      // Rows sharing the page's last timestamp are fetched whole in one go, so none is skipped at the page edge.
      const edge = rows.length === PAGE ? await db.select().from(samples).where(and(eq(samples.userId, userId), eq(samples.recordedAt, last.recordedAt))) : [];
      const page = edge.length ? [...rows.filter((row) => row.recordedAt.getTime() !== last.recordedAt.getTime()), ...edge] : rows;
      for (const { userId: _owner, metricId, ...row } of page) {
        yield `${first ? "" : ","}${JSON.stringify(attributed({ metric: code(metricId), ...row }))}`;
        first = false;
      }
      if (rows.length < PAGE) break;
      after = last.recordedAt;
    }
    yield `]}`;
  }

  const iterator = parts();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      } catch (error) {
        console.error("[export] failed", error);
        controller.error(error);
      }
    },
  });
}
