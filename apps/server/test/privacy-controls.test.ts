import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, connections, events, rawPayloads, samples, scores } from "../src/db/schema/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- API results are checked field by field */

/**
 * What the privacy policy promises about consent: withdrawing a category deletes what is held in
 * it, withdrawing assistant access ends every assistant's access at once, health data the user
 * does not allow is not kept even as received, and deleting the account tells Garmin first.
 * Garmin is a stand-in here, as in providers.test.ts.
 */
type Reply = Response | ((url: URL, init: RequestInit) => Response | Promise<Response>);
let routes: Record<string, Reply> = {};
const calls: string[] = [];
const providerHttp: typeof fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const key = `${init.method ?? "GET"} ${url.host}${url.pathname}`;
  calls.push(key);
  const match = Object.keys(routes).sort((a, b) => b.length - a.length).find((route) => key.startsWith(route));
  if (!match) return new Response("no such route in test", { status: 500 });
  const reply = routes[match]!;
  return typeof reply === "function" ? reply(url, init) : reply.clone();
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp({ GARMIN_CLIENT_ID: "garmin-app", GARMIN_CLIENT_SECRET: "garmin-secret", GARMIN_WEBHOOK_SECRET: "push-secret-123", GARMIN_BACKFILL_DAYS: "0" }, { providerHttp });
});
afterAll(() => t.stop());

const today = localDateInZone(new Date(), "UTC");
const day = (offset: number) => addDays(today, offset);
const start = Math.floor(Date.parse(`${day(-1)}T08:00:00Z`) / 1000);
type Api = Awaited<ReturnType<typeof t.signIn>>;

const G = "apis.garmin.com";
const push = (body: unknown) => t.app.request("/api/webhooks/garmin/push-secret-123", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function signInAtGarmin(api: Api, garminUserId: string) {
  const { url } = (await (await api("/api/connections/garmin/authorize")).json()) as { url: string };
  routes = {
    "POST diauth.garmin.com/di-oauth2-service/oauth/token": json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 86_400 }),
    [`GET ${G}/partner-gateway/rest/user/id`]: json({ userId: garminUserId }),
    [`GET ${G}/partner-gateway/rest/user/permissions`]: json({ permissions: ["ACTIVITY_EXPORT", "HEALTH_EXPORT"] }),
    [`DELETE ${G}/partner-gateway/rest/user/registration`]: new Response(null, { status: 204 }),
  };
  const back = await api(`/api/connections/garmin/callback?code=xyz&state=${encodeURIComponent(new URL(url).searchParams.get("state")!)}`, { redirect: "manual" });
  expect(back.headers.get("location")).toBe("/settings/data-sources?connected=garmin");
}
const garminPush = (garminUserId: string) => ({
  dailies: [{ userId: garminUserId, summaryId: `d-${garminUserId}`, calendarDate: day(-1), startTimeInSeconds: start - 8 * 3600, startTimeOffsetInSeconds: 0, steps: 8421, restingHeartRateInBeatsPerMinute: 48 }],
  sleeps: [{ userId: garminUserId, summaryId: `s-${garminUserId}`, calendarDate: day(-1), startTimeInSeconds: start - 8 * 3600, startTimeOffsetInSeconds: 0, durationInSeconds: 7 * 3600, overallSleepScore: { value: 79 } }],
  bodyComps: [{ userId: garminUserId, summaryId: `b-${garminUserId}`, measurementTimeInSeconds: start, measurementTimeOffsetInSeconds: 0, weightInGrams: 70_900 }],
  activities: [{ userId: garminUserId, summaryId: `a-${garminUserId}`, activityId: 4242, activityType: "RUNNING", activityName: "Morning run", startTimeInSeconds: start, startTimeOffsetInSeconds: 0, durationInSeconds: 3000, distanceInMeters: 9100 }],
});

const setConsent = (api: Api, category: string, granted: boolean) => api("/api/consents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ category, granted }) });
const eventsOf = async (userId: string, category: string) => (await t.db.select().from(events).where(and(eq(events.userId, userId), eq(events.category, category as any)))).length;
const rawKinds = async (userId: string) => (await t.db.select({ kind: rawPayloads.kind }).from(rawPayloads).where(eq(rawPayloads.userId, userId))).map((row) => row.kind).sort();
const samplesOf = async (userId: string) => (await t.db.select().from(samples).where(eq(samples.userId, userId))).length;
const auditTypes = async (userId: string) => (await t.db.select({ type: auditLog.entityType }).from(auditLog).where(eq(auditLog.userId, userId))).map((row) => row.type).sort();

describe("withdrawing a consent category", () => {
  it("deletes what is held in that category, from every source, and nothing else", async () => {
    const { api, userId } = await t.createUser("withdraw@example.com", ["activity", "health_metrics", "sleep", "body", "nutrition", "assistant_access"]);
    await signInAtGarmin(api, "g-withdraw");
    expect((await push(garminPush("g-withdraw"))).status).toBe(200);
    expect(t.jobs.failures).toEqual([]);
    const { call, client } = await t.connectAssistant(api);
    await call("log_measurement", { metric: "weight", value: 71.2, at: `${day(-2)}T07:00` });
    await call("log_activity", { sport: "running", startAt: `${day(-3)}T07:00:00Z`, durationS: 1800 });
    await call("log_water", { volumeMl: 500, at: `${day(-1)}T10:00` });
    await client.close();

    expect(await eventsOf(userId, "sleep")).toBe(1);
    expect(await eventsOf(userId, "workout")).toBe(2);
    expect(await rawKinds(userId)).toEqual(["activities", "bodyComps", "dailies", "sleeps"]);
    const weights = await samplesOf(userId);

    // Sleep: the night, its score and the stored sleep push go; the rest stays.
    expect((await setConsent(api, "sleep", false)).status).toBe(200);
    expect(await eventsOf(userId, "sleep")).toBe(0);
    expect(await t.db.select().from(scores).where(and(eq(scores.userId, userId), eq(scores.kind, "sleep")))).toEqual([]);
    expect(await rawKinds(userId)).toEqual(["activities", "bodyComps", "dailies"]);
    expect(await eventsOf(userId, "workout")).toBe(2);
    expect(await samplesOf(userId)).toBe(weights);

    // Body: weights from Garmin and from the assistant go, with the audit copy of the assistant's entry.
    expect(await auditTypes(userId)).toEqual(["activity", "measurement", "water"]);
    await setConsent(api, "body", false);
    expect(await samplesOf(userId)).toBe(0);
    expect(await auditTypes(userId)).toEqual(["activity", "water"]);
    expect(await rawKinds(userId)).toEqual(["activities", "dailies"]);

    // Activities: both workouts go, whatever their source.
    await setConsent(api, "activity", false);
    expect(await eventsOf(userId, "workout")).toBe(0);
    expect(await auditTypes(userId)).toEqual(["water"]);
    expect(await rawKinds(userId)).toEqual(["dailies"]);

    // Nutrition: the water entry goes.
    await setConsent(api, "nutrition", false);
    expect(await eventsOf(userId, "hydration")).toBe(0);
    expect(await auditTypes(userId)).toEqual([]);

    // The decisions themselves are kept: they are the record of what the user chose.
    const consents = (await (await api("/api/consents")).json()) as any;
    expect(consents.consents.filter((consent: any) => !consent.granted).map((consent: any) => consent.category).sort()).toEqual(["activity", "body", "nutrition", "sleep"]);
  });

  it("ends every assistant's access at once when assistant access is switched off", async () => {
    const { api } = await t.createUser("assistant-off@example.com", ["activity", "assistant_access"]);
    const first = await t.connectAssistant(api);
    expect((await first.client.listTools()).tools.length).toBeGreaterThan(0);
    await first.client.close();

    await setConsent(api, "assistant_access", false);
    expect(((await (await api("/api/assistants")).json()) as any).assistants).toEqual([]);
    const knock = await t.app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${first.tokens.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(knock.status).toBe(401);
  });
});

describe("health data the user does not allow", () => {
  it("is dropped on arrival from Garmin, not even kept as received, and so are kinds Supabody does not use", async () => {
    const { api, userId } = await t.createUser("garmin-partial@example.com", ["activity"]);
    await signInAtGarmin(api, "g-partial");
    await push({ ...garminPush("g-partial"), epochs: [{ userId: "g-partial", summaryId: "e1", steps: 12 }] });
    expect(t.jobs.failures).toEqual([]);
    expect(await rawKinds(userId)).toEqual(["activities"]);
    expect(await eventsOf(userId, "workout")).toBe(1);
    expect(await eventsOf(userId, "sleep")).toBe(0);
    expect(await samplesOf(userId)).toBe(0);
  });

  it("is dropped for a connection whose access was withdrawn at Garmin", async () => {
    const { api, userId } = await t.createUser("garmin-revoked@example.com", ["activity", "health_metrics", "sleep", "body"]);
    await signInAtGarmin(api, "g-revoked");
    await t.db.update(connections).set({ status: "revoked" }).where(eq(connections.userId, userId));
    await push(garminPush("g-revoked"));
    expect(await rawKinds(userId)).toEqual([]);
  });
});

describe("deleting the account", () => {
  it("tells Garmin to end Supabody's access before the data goes", async () => {
    const { api, userId } = await t.createUser("leaving@example.com", ["activity"]);
    await signInAtGarmin(api, "g-leaving");
    calls.length = 0;
    const deleted = await api("/api/account", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmEmail: "leaving@example.com" }) });
    expect(deleted.status).toBe(200);
    expect(calls).toContain(`DELETE ${G}/partner-gateway/rest/user/registration`);
    expect(await t.db.select().from(connections).where(eq(connections.userId, userId))).toEqual([]);
  });

  it("goes ahead when Garmin does not answer", async () => {
    const { api } = await t.createUser("leaving-anyway@example.com", ["activity"]);
    await signInAtGarmin(api, "g-leaving-anyway");
    routes[`DELETE ${G}/partner-gateway/rest/user/registration`] = new Response("down", { status: 503 });
    const deleted = await api("/api/account", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmEmail: "leaving-anyway@example.com" }) });
    expect(deleted.status).toBe(200);
  });
});

describe("Garmin attribution", () => {
  it("names the Garmin device on the dashboard, in assistant answers, widget results and exports, and stays away otherwise", async () => {
    const { api } = await t.createUser("attribution@example.com", ["activity", "health_metrics", "sleep", "body", "assistant_access"]);
    await signInAtGarmin(api, "g-attr");
    const body = garminPush("g-attr");
    body.activities[0] = { ...body.activities[0]!, deviceName: "Forerunner 965" } as (typeof body.activities)[number];
    await push(body);
    expect(t.jobs.failures).toEqual([]);

    const attribution = (await (await api("/api/data/attribution")).json()) as any;
    expect(attribution.garmin).toEqual(["Garmin", "Garmin Forerunner 965"]);

    const { call, client } = await t.connectAssistant(api);
    const overview = await call<any>("get_overview");
    expect(overview.garminAttribution.devices).toEqual(["Garmin", "Garmin Forerunner 965"]);
    expect(overview.garminAttribution.instruction).toMatch(/Garmin \[device model\]/);
    const trend = await call<any>("get_weight_trend", { range: "30d" });
    expect(trend.garminData).toBe(true);
    await client.close();

    const exported = (await (await api("/api/account/export")).json()) as any;
    expect(exported.workouts[0]).toMatchObject({ dataSource: "Garmin Forerunner 965" });
    expect(exported.dataSources.map((source: any) => source.label).sort()).toEqual(["Garmin", "Garmin Forerunner 965"]);
    expect(exported.dailyValues.every((row: any) => row.dataSource === "Garmin")).toBe(true);

    const other = await t.createUser("no-garmin@example.com", ["body", "assistant_access"]);
    expect(((await (await other.api("/api/data/attribution")).json()) as any).garmin).toBeNull();
    const assistant = await t.connectAssistant(other.api);
    await assistant.call("log_measurement", { metric: "weight", value: 70 });
    const plain = await assistant.call<any>("get_weight_trend", { range: "30d" });
    expect(plain.garminAttribution).toBeUndefined();
    expect(plain.garminData).toBeUndefined();
    await assistant.client.close();
  });
});
