import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connections, events, rawPayloads, syncRuns } from "../src/db/schema/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- API results are checked field by field */

/**
 * Run history, Garmin history requests, permission notices and cycle tracking.
 * Garmin is a stand-in here (same router as providers.test.ts): none of this has
 * been run against Garmin's live service.
 */
type Reply = Response | ((url: URL, init: RequestInit) => Response | Promise<Response>);
let routes: Record<string, Reply> = {};
const calls: Array<{ key: string; url: URL; headers: Record<string, string> }> = [];
const providerHttp: typeof fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const key = `${init.method ?? "GET"} ${url.host}${url.pathname}`;
  calls.push({ key, url, headers: Object.fromEntries(new Headers(init.headers).entries()) });
  const match = Object.keys(routes).sort((a, b) => b.length - a.length).find((route) => key.startsWith(route));
  if (!match) return new Response("no such route in test", { status: 500 });
  const reply = routes[match]!;
  if (typeof reply === "function") return reply(url, init);
  return new Response(reply.status === 204 || reply.status === 202 ? null : await reply.clone().arrayBuffer(), { status: reply.status, headers: reply.headers });
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const status = (code: number, headers: Record<string, string> = {}) => new Response(code === 202 || code === 204 ? null : "", { status: code, headers });
const called = (prefix: string) => calls.filter((call) => call.key.startsWith(prefix));

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp(
    { GARMIN_CLIENT_ID: "garmin-app", GARMIN_CLIENT_SECRET: "garmin-secret", GARMIN_WEBHOOK_SECRET: "push-secret-123", GARMIN_PERSONAL_KEYS: "true", GARMIN_BACKFILL_REQUESTS_PER_MINUTE: "60000" },
    { providerHttp },
  );
});
afterAll(() => t.stop());

const ALL = ["activity", "health_metrics", "sleep", "body"] as const;
const today = localDateInZone(new Date(), "UTC");
const day = (offset: number) => addDays(today, offset);
type Api = Awaited<ReturnType<typeof t.signIn>>;
const connectionOf = async (api: Api, id = "garmin") => ((await (await api("/api/connections")).json()) as any).providers.find((provider: any) => provider.id === id).connection;
const storedConnection = async (userId: string) => (await t.db.select().from(connections).where(eq(connections.userId, userId)))[0]!;
const runsOf = (userId: string) => t.db.select().from(syncRuns).where(eq(syncRuns.userId, userId)).orderBy(desc(syncRuns.startedAt), desc(syncRuns.finishedAt));

const P = "personal.connectapi.garmin.com";
const jwt = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString("base64url")}.s`;
const recent = (url: URL) => (url.searchParams.get("endDate") ?? url.pathname.split("/").at(-1)) === today;
function personalRoutes(): Record<string, Reply> {
  return {
    [`POST ${P}/personalapitoken-service/personal-api/personal-api-key/token`]: () => new Response(jwt),
    [`GET ${P}/activitylist-service/activities/search/activities`]: json([]),
    [`GET ${P}/usersummary-service/v2/dailysummaries`]: (url) => (recent(url) ? json({ data: [{ calendarDate: day(-1), movement: { steps: { value: 9000 } }, heartRate: { restingValue: 50 } }] }) : json({ data: [] })),
    [`GET ${P}/sleep-service/sleep/dailySleepSummariesByDate`]: json([]),
    [`GET ${P}/hrv-service/hrv/daily/`]: status(204),
    [`GET ${P}/weight-service/weight/all/`]: (url) => (recent(url) ? json([{ date: Date.parse(`${day(-1)}T08:00:00Z`), timestampGMT: Date.parse(`${day(-1)}T06:00:00Z`), weight: 70_000 }]) : json([])),
    [`GET ${P}/metrics-service/metrics/maxmet/daily/`]: json([]),
  };
}

describe("sync run history", () => {
  let api: Api;
  let userId: string;

  it("records each sync with its trigger, outcome and the number of records written", async () => {
    // No consent for body data: the weight must be left out, and the history says so.
    ({ api, userId } = await t.createUser("runs@example.com", ["activity", "health_metrics", "sleep"]));
    routes = personalRoutes();
    expect((await api("/api/connections/garmin/personal", { method: "POST", body: JSON.stringify({ apiKey: "secret-key-1" }) })).status).toBe(200);
    expect(t.jobs.failures).toEqual([]);

    const runs = await runsOf(userId);
    // The first pass and one per step back through the year, all started by the user connecting.
    expect(runs.length).toBeGreaterThan(10);
    expect(runs.every((run) => run.trigger === "manual" && run.outcome === "success" && run.errorKind === null)).toBe(true);
    const first = runs.at(-1)!;
    expect(first.records).toEqual({ workouts: 0, sleeps: 0, samples: 0, dailyValues: 2, scores: 0, cycles: 0 });
    expect(first.message).toBe("1 record was not stored because that kind of data is switched off in Settings → Privacy and data.");
    expect(first.finishedAt.getTime()).toBeGreaterThanOrEqual(first.startedAt.getTime());

    const shown = (await connectionOf(api)).recentRuns;
    expect(shown).toHaveLength(5);
    expect(shown[0]).toMatchObject({ trigger: "manual", outcome: "success", records: 0, errorKind: null, message: null });
    expect(Date.parse(shown[0].startedAt)).toBeGreaterThanOrEqual(Date.parse(shown[4].startedAt));
  });

  it("marks scheduled and requested syncs apart", async () => {
    await t.providers.enqueueDueSyncs();
    expect((await runsOf(userId))[0]).toMatchObject({ trigger: "schedule", outcome: "success" });
    await api("/api/connections/garmin/sync", { method: "POST" });
    expect((await runsOf(userId))[0]).toMatchObject({ trigger: "manual", outcome: "success" });
  });

  it("says why a sync failed, without any secret", async () => {
    routes = { ...personalRoutes(), [`GET ${P}/activitylist-service/activities/search/activities`]: status(429, { "retry-after": "120" }) };
    await api("/api/connections/garmin/sync", { method: "POST" });
    const [limited] = (await connectionOf(api)).recentRuns;
    expect(limited).toMatchObject({ trigger: "manual", outcome: "failed", errorKind: "rate_limited", records: 0 });
    expect(limited.message).toBe("The service is limiting requests. Syncing will continue later. (personal.connectapi.garmin.com answered 429)");

    routes = { [`POST ${P}/personalapitoken-service`]: status(401), [`GET ${P}/`]: status(401) };
    await t.providers.enqueueDueSyncs();
    const connection = await connectionOf(api);
    expect(connection.status).toBe("revoked");
    expect(connection.recentRuns[0]).toMatchObject({ trigger: "schedule", outcome: "failed", errorKind: "credentials" });
    expect(connection.recentRuns[0].message).toMatch(/Connect again/);

    // An unexpected failure is recorded in general terms only: its text could hold anything.
    const stored = await storedConnection(userId);
    await t.db.update(connections).set({ status: "error", credentials: "not-decryptable" }).where(eq(connections.userId, userId));
    await expect(t.providers.runSync(stored.id, "manual")).rejects.toThrow();
    await t.db.update(connections).set({ credentials: stored.credentials }).where(eq(connections.userId, userId));
    expect((await runsOf(userId))[0]).toMatchObject({ trigger: "manual", outcome: "failed", errorKind: "unexpected", message: "Syncing failed unexpectedly. It will be retried." });
    const all = JSON.stringify(await runsOf(userId));
    expect(all).not.toContain("secret-key-1");
    expect(all).not.toContain(jwt);
  });

  it("keeps a bounded history and includes it in the export", async () => {
    const stored = await storedConnection(userId);
    for (let i = 0; i < 60; i++) {
      await t.db.insert(syncRuns).values({ userId, connectionId: stored.id, provider: "garmin", trigger: "schedule", startedAt: new Date(Date.now() - (100 - i) * 60_000), finishedAt: new Date(), outcome: "success", records: { workouts: 0, sleeps: 0, samples: 0, dailyValues: 0, scores: 0, cycles: 0 } });
    }
    await t.db.update(connections).set({ status: "active" }).where(eq(connections.id, stored.id));
    routes = personalRoutes();
    await t.providers.runSync(stored.id, "manual");
    const runs = await runsOf(userId);
    expect(runs).toHaveLength(50);
    // The newest run survived the clean-up.
    expect(runs.some((run) => run.trigger === "manual" && run.startedAt.getTime() > Date.now() - 30_000)).toBe(true);

    const exportText = await (await api("/api/account/export")).text();
    const exported = JSON.parse(exportText);
    expect(exported.syncRuns).toHaveLength(50);
    expect(exported.syncRuns[0]).toMatchObject({ provider: "garmin", trigger: expect.any(String), outcome: expect.any(String), records: expect.any(Object) });
    expect(exported.syncRuns[0].userId).toBeUndefined();
    expect(exportText).not.toContain("secret-key-1");
  });

  it("removes the history with the connection", async () => {
    routes = {};
    expect((await api("/api/connections/garmin", { method: "DELETE" })).status).toBe(200);
    expect(await runsOf(userId)).toEqual([]);
  });
});

const G = "apis.garmin.com";
const BACKFILL = `GET ${G}/wellness-api/rest/backfill/`;
const push = (body: unknown) => t.app.request("/api/webhooks/garmin/push-secret-123", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Sends a signed-in user through Garmin's sign-in. `extra` routes decide how Garmin answers what follows. */
async function signInAtGarmin(api: Api, garminUserId: string, permissions: string[], extra: Record<string, Reply> = {}) {
  const { url } = (await (await api("/api/connections/garmin/authorize")).json()) as { url: string };
  routes = {
    "POST diauth.garmin.com/di-oauth2-service/oauth/token": json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 86_400 }),
    [`GET ${G}/partner-gateway/rest/user/id`]: json({ userId: garminUserId }),
    [`GET ${G}/partner-gateway/rest/user/permissions`]: json({ permissions }),
    [BACKFILL]: status(202),
    ...extra,
  };
  calls.length = 0;
  const back = await api(`/api/connections/garmin/callback?code=xyz&state=${encodeURIComponent(new URL(url).searchParams.get("state")!)}`, { redirect: "manual" });
  expect(back.headers.get("location")).toBe("/settings/data-sources?connected=garmin");
  expect(t.jobs.failures).toEqual([]);
}
const WITH_HISTORY = ["ACTIVITY_EXPORT", "HEALTH_EXPORT", "HISTORICAL_DATA_EXPORT"];
const requests = () =>
  called(BACKFILL).map((call) => ({
    type: call.url.pathname.split("/").at(-1)!,
    from: Number(call.url.searchParams.get("summaryStartTimeInSeconds")),
    to: Number(call.url.searchParams.get("summaryEndTimeInSeconds")),
  }));
const DAY_S = 86_400;

describe("Garmin history requests (partner mode)", () => {
  it("asks for the configured depth after connecting: per data type, 30 days at most per request, newest first", async () => {
    const { api, userId } = await t.createUser("backfill@example.com", [...ALL]);
    await signInAtGarmin(api, "g-backfill", WITH_HISTORY);

    const sent = requests();
    const types = ["activities", "dailies", "sleeps", "hrv", "bodyComps", "userMetrics", "pulseOx", "respiration"];
    // 90 days in three ranges, each asked once per type. Cycle tracking is not asked for: the user has not allowed it.
    expect(sent.map((request) => request.type)).toEqual([...types, ...types, ...types]);
    expect(called(BACKFILL).every((call) => call.headers.authorization === "Bearer access-1")).toBe(true);
    const ranges = [sent[0]!, sent[8]!, sent[16]!];
    for (const range of ranges) expect(range.to - range.from).toBeLessThanOrEqual(30 * DAY_S);
    expect(sent.filter((request) => request.from === ranges[0]!.from).length).toBe(8);
    // Newest first, without gaps, reaching back 90 days and not past now.
    expect(ranges[0]!.to).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(ranges[0]!.to).toBeGreaterThan(Math.floor(Date.now() / 1000) - 60);
    expect(ranges[1]!.to).toBe(ranges[0]!.from);
    expect(ranges[2]!.to).toBe(ranges[1]!.from);
    expect(ranges[2]!.from).toBe(Date.parse(`${day(-89)}T00:00:00Z`) / 1000);

    const stored = await storedConnection(userId);
    expect(stored.backfillState).toEqual({ from: day(-89), to: today, pending: [], blocked: [] });
    expect(stored.scopes).toBe(WITH_HISTORY.join(","));
    const runs = (await connectionOf(api)).recentRuns;
    expect(runs).toHaveLength(3);
    expect(runs[2]).toMatchObject({ trigger: "backfill", outcome: "success", records: 0 });
    expect(runs[2].message).toBe(`Asked Garmin for the history from ${day(-29)} to ${today} (${types.join(", ")}). Garmin sends it over the next minutes.`);
  });

  it("asks only for the gap when the user connects again", async () => {
    const api = await t.signIn("backfill@example.com");
    const stored = (await t.db.select().from(connections).where(eq(connections.externalUserId, "g-backfill")))[0]!;
    // Data last arrived ten days ago, then access was withdrawn.
    await t.db.update(connections).set({ status: "revoked", lastSyncedAt: new Date(`${day(-10)}T12:00:00Z`) }).where(eq(connections.id, stored.id));
    await signInAtGarmin(api, "g-backfill", WITH_HISTORY);
    const sent = requests();
    expect(sent).toHaveLength(8);
    expect(new Set(sent.map((request) => request.from))).toEqual(new Set([Date.parse(`${day(-11)}T00:00:00Z`) / 1000]));
    expect((await storedConnection(stored.userId)).backfillState).toMatchObject({ from: day(-89), to: today, pending: [] });
  });

  it("treats 409 as already requested and stops asking for a type Garmin refuses", async () => {
    const { api, userId } = await t.createUser("backfill-409@example.com", [...ALL]);
    await signInAtGarmin(api, "g-409", WITH_HISTORY, {
      [`${BACKFILL}sleeps`]: json({ errorMessage: "duplicate backfill processed at 2026-11-01 [1 to 2]" }, 409),
      [`${BACKFILL}hrv`]: json({ errorMessage: "summaryStartTimeInSeconds is before min start time" }, 400),
    });
    const sent = requests();
    // Sleep is asked for in every range (a repeat does no harm); HRV only once, because older ranges would be refused too.
    expect(sent.filter((request) => request.type === "sleeps")).toHaveLength(3);
    expect(sent.filter((request) => request.type === "hrv")).toHaveLength(1);
    expect(sent.filter((request) => request.type === "dailies")).toHaveLength(3);
    expect((await storedConnection(userId)).backfillState).toMatchObject({ pending: [], blocked: ["hrv"] });
    const runs = (await connectionOf(api)).recentRuns;
    expect(runs.every((run: any) => run.outcome === "success")).toBe(true);
    expect(runs[2].message).toMatch(/Garmin refused: hrv\./);
    expect((await connectionOf(api)).status).toBe("active");
  });

  it("checks the permissions first and asks for nothing without the historical-data permission", async () => {
    const { api, userId } = await t.createUser("backfill-none@example.com", [...ALL]);
    await signInAtGarmin(api, "g-none", ["ACTIVITY_EXPORT", "HEALTH_EXPORT"]);
    expect(called(`GET ${G}/partner-gateway/rest/user/permissions`).length).toBeGreaterThan(0);
    expect(requests()).toEqual([]);
    const connection = await connectionOf(api);
    expect(connection.status).toBe("active");
    expect(connection.recentRuns).toMatchObject([{ trigger: "backfill", outcome: "skipped", errorKind: null }]);
    expect(connection.recentRuns[0].message).toMatch(/historical data is switched off/);

    // The user later allows it at Garmin. Garmin announces the change; the notice itself is not trusted, the permissions are read again.
    routes = { ...routes, [`GET ${G}/partner-gateway/rest/user/permissions`]: json({ permissions: WITH_HISTORY }) };
    calls.length = 0;
    expect((await push({ userPermissionsChange: [{ userId: "g-none", summaryId: "p1", permissions: ["SOMETHING_STALE"], changeTimeInSeconds: 1 }] })).status).toBe(200);
    expect(t.jobs.failures).toEqual([]);
    expect((await storedConnection(userId)).scopes).toBe(WITH_HISTORY.join(","));
    expect(requests()).toHaveLength(24);
    const runs = await runsOf(userId);
    expect(runs.find((run) => run.trigger === "push")!.message).toBe(`What you share with Supabody at Garmin changed. It is now: ${WITH_HISTORY.join(", ")}.`);

    // A second notice with unchanged permissions does not start the history requests again.
    calls.length = 0;
    await push({ userPermissionsChange: [{ userId: "g-none", summaryId: "p2", permissions: WITH_HISTORY, changeTimeInSeconds: 2 }] });
    expect(requests()).toEqual([]);
  });

  it("only asks for what the user shares with Supabody and lets it store", async () => {
    // No sleep or body consent here, and no activity permission at Garmin.
    const { api } = await t.createUser("backfill-partial@example.com", ["activity", "health_metrics", "reproductive_health"]);
    await signInAtGarmin(api, "g-partial", ["HEALTH_EXPORT", "HISTORICAL_DATA_EXPORT"]);
    expect([...new Set(requests().map((request) => request.type))]).toEqual(["dailies", "hrv", "userMetrics", "pulseOx", "respiration", "mct"]);
  });

  it("stops when Garmin says the historical-data permission is missing after all (412)", async () => {
    const { api, userId } = await t.createUser("backfill-412@example.com", [...ALL]);
    await signInAtGarmin(api, "g-412", WITH_HISTORY, { [BACKFILL]: status(412) });
    expect(requests()).toHaveLength(1);
    expect((await storedConnection(userId)).backfillState).toMatchObject({ pending: [] });
    expect((await connectionOf(api)).recentRuns[0]).toMatchObject({ outcome: "skipped" });
  });

  it("waits when Garmin limits requests, then carries on where it stopped", async () => {
    const { api, userId } = await t.createUser("backfill-429@example.com", [...ALL]);
    let limited = true;
    await signInAtGarmin(api, "g-429", WITH_HISTORY, {
      [`${BACKFILL}sleeps`]: () => {
        if (!limited) return status(202);
        limited = false;
        return status(429, { "retry-after": "300" });
      },
    });
    const sent = requests();
    // The types before the limit are not asked for twice in that range; sleep is retried once.
    expect(sent.filter((request) => request.type === "activities")).toHaveLength(3);
    expect(sent.filter((request) => request.type === "sleeps")).toHaveLength(4);
    const runs = await runsOf(userId);
    expect(runs.some((run) => run.message?.startsWith("Garmin is limiting requests."))).toBe(true);
    expect((await storedConnection(userId)).backfillState).toMatchObject({ pending: [] });
  });

  it("gives up a range after repeated failures, and marks the connection when access is gone", async () => {
    const { api, userId } = await t.createUser("backfill-500@example.com", [...ALL]);
    await signInAtGarmin(api, "g-500", WITH_HISTORY, { [BACKFILL]: status(503) });
    expect(t.jobs.failures).toEqual([]);
    // Five tries per range, three ranges.
    expect(requests()).toHaveLength(15);
    const runs = await runsOf(userId);
    expect(runs.every((run) => run.outcome === "failed" && run.errorKind === "unavailable")).toBe(true);
    expect(runs.filter((run) => run.message?.endsWith("This range was given up."))).toHaveLength(3);

    await t.db.update(connections).set({ status: "revoked", lastSyncedAt: new Date(`${day(-5)}T00:00:00Z`) }).where(eq(connections.userId, userId));
    await signInAtGarmin(api, "g-500", WITH_HISTORY, { [BACKFILL]: status(401) });
    expect((await connectionOf(api)).status).toBe("revoked");
    expect((await runsOf(userId))[0]).toMatchObject({ trigger: "backfill", outcome: "failed", errorKind: "credentials" });
  });
});

describe("Garmin cycle tracking", () => {
  const cycleEvents = (userId: string) => t.db.select().from(events).where(eq(events.userId, userId)).then((rows) => rows.filter((row) => row.category === "menstrual_cycle"));
  const mct = (garminUserId: string) => ({
    mct: [
      { userId: garminUserId, summaryId: "m1", periodStartDate: day(-40), periodLength: 5, cycleLength: 28, predictedCycleLength: 28, currentPhaseType: "LUTEAL", dayInCycle: 28 },
      { userId: garminUserId, summaryId: "m2", periodStartDate: day(-12), periodLength: 4, predictedCycleLength: 29, currentPhaseType: "FOLLICULAR", dayInCycle: 13, isPredictedCycle: false },
      // A forecast and a pregnancy record: neither is stored.
      { userId: garminUserId, summaryId: "m3", periodStartDate: day(17), periodLength: 4, predictedCycleLength: 29, isPredictedCycle: true },
      { userId: garminUserId, summaryId: "m4", periodStartDate: day(-200), currentPhaseType: "SECOND_TRIMESTER", pregnancySnapshot: { dueDate: day(100) } },
    ],
  });

  it("drops pushed cycle data on arrival when the user has not allowed that category", async () => {
    const { api, userId } = await t.createUser("cycle-no@example.com", [...ALL, "assistant_access"]);
    await signInAtGarmin(api, "g-cycle-no", ["HEALTH_EXPORT"]);
    expect((await push(mct("g-cycle-no"))).status).toBe(200);
    expect(await cycleEvents(userId)).toEqual([]);
    // Not even the received payload is kept.
    expect((await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, userId))).filter((payload) => payload.kind === "mct")).toEqual([]);
    const { call, client } = await t.connectAssistant(api);
    await expect(call("list_menstrual_cycles")).rejects.toThrow(/Cycle tracking/);
    await client.close();
  });

  it("stores pushed cycles with consent, serves them to the assistant and exports them", async () => {
    const { api, userId } = await t.createUser("cycle-yes@example.com", [...ALL, "reproductive_health", "assistant_access"]);
    await signInAtGarmin(api, "g-cycle-yes", ["HEALTH_EXPORT"]);
    await push(mct("g-cycle-yes"));
    expect(t.jobs.failures).toEqual([]);

    const { call, client } = await t.connectAssistant(api);
    const listed = await call<any>("list_menstrual_cycles");
    expect(listed.cycles).toEqual([
      { startDate: day(-40), periodLengthDays: 5, lengthDays: 28, expectedLengthDays: 28, source: "garmin" },
      { startDate: day(-12), periodLengthDays: 4, lengthDays: null, expectedLengthDays: 29, source: "garmin" },
    ]);
    expect((await call<any>("list_menstrual_cycles", { from: day(-20), to: day(-1) })).cycles).toHaveLength(1);
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "list_menstrual_cycles")!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect((await runsOf(userId))[0]).toMatchObject({ trigger: "push", outcome: "success", records: { cycles: 2, workouts: 0 } });

    const stored = await cycleEvents(userId);
    expect(stored.map((event) => event.localDate).sort()).toEqual([day(-40), day(-12)]);
    // Day-valued: the event starts when that calendar day starts for the user, and carries the offset.
    const current = stored.find((event) => event.localDate === day(-12))!;
    expect(current.utcOffsetSeconds).not.toBeNull();
    expect(new Date(current.startAt.getTime() + current.utcOffsetSeconds! * 1000).toISOString()).toBe(`${day(-12)}T00:00:00.000Z`);

    // The user corrects the start of the current period by a day: the record is replaced, not doubled.
    await push({ mct: [{ userId: "g-cycle-yes", summaryId: "m2b", periodStartDate: day(-13), periodLength: 5, predictedCycleLength: 29 }] });
    expect((await call<any>("list_menstrual_cycles")).cycles).toEqual([
      { startDate: day(-40), periodLengthDays: 5, lengthDays: 27, expectedLengthDays: 28, source: "garmin" },
      { startDate: day(-13), periodLengthDays: 5, lengthDays: null, expectedLengthDays: 29, source: "garmin" },
    ]);

    const exported = JSON.parse(await (await api("/api/account/export")).text());
    expect(exported.menstrualCycles).toMatchObject([
      { localDate: day(-40), category: "menstrual_cycle", periodLengthDays: 5, cycleLengthDays: 28 },
      { localDate: day(-13), periodLengthDays: 5, cycleLengthDays: null, predictedCycleLengthDays: 29 },
    ]);
    await client.close();
  });

  const summaryRoute = `GET ${P}/periodichealth-service/menstrualcycle/summary/`;
  const summaries: Reply = (url) => {
    const date = url.pathname.split("/").at(-1)!;
    if (date >= day(-12)) return json({ startDate: { date: `${day(-12)}T00:00:00.0`, localDate: day(-12) }, periodLength: 4, predictedCycleLength: 29, dayInCycle: 13, currentPhase: 2, predictedCycle: false, pregnancyCycle: false, fertileWindowStart: 10 });
    if (date >= day(-40)) return json({ startDate: { localDate: day(-40) }, periodLength: 5, predictedCycleLength: 28, predictedCycle: false });
    return status(204);
  };

  it("reads cycles with a Personal API key, walking back cycle by cycle, only when the user allows it", async () => {
    const without = await t.createUser("cycle-personal-no@example.com", [...ALL]);
    routes = { ...personalRoutes(), [summaryRoute]: summaries };
    calls.length = 0;
    expect((await without.api("/api/connections/garmin/personal", { method: "POST", body: JSON.stringify({ apiKey: "k1" }) })).status).toBe(200);
    // Not allowed, so not even asked for.
    expect(called(summaryRoute)).toEqual([]);
    expect(await cycleEvents(without.userId)).toEqual([]);

    const allowed = await t.createUser("cycle-personal@example.com", [...ALL, "reproductive_health", "assistant_access"]);
    calls.length = 0;
    expect((await allowed.api("/api/connections/garmin/personal", { method: "POST", body: JSON.stringify({ apiKey: "k2" }) })).status).toBe(200);
    expect(t.jobs.failures).toEqual([]);
    // First pass (the last four weeks): today's cycle, then the one before it, which began before the window.
    expect(called(summaryRoute).slice(0, 2).map((call) => call.url.pathname.split("/").at(-1))).toEqual([today, day(-13)]);
    const { call, client } = await t.connectAssistant(allowed.api);
    expect((await call<any>("list_menstrual_cycles")).cycles).toEqual([
      { startDate: day(-40), periodLengthDays: 5, lengthDays: 28, expectedLengthDays: 28, source: "garmin" },
      { startDate: day(-12), periodLengthDays: 4, lengthDays: null, expectedLengthDays: 29, source: "garmin" },
    ]);
    await client.close();
    expect((await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, allowed.userId))).some((payload) => payload.kind === "menstrualCycles")).toBe(true);
    // The next sync changes nothing and adds no copies.
    await allowed.api("/api/connections/garmin/sync", { method: "POST" });
    expect(await cycleEvents(allowed.userId)).toHaveLength(2);
  });

  it("keeps syncing everything else when Garmin does not offer cycle data for the account", async () => {
    const { api } = await t.createUser("cycle-personal-403@example.com", [...ALL, "reproductive_health"]);
    routes = { ...personalRoutes(), [summaryRoute]: status(403) };
    await api("/api/connections/garmin/personal", { method: "POST", body: JSON.stringify({ apiKey: "k3" }) });
    const connection = await connectionOf(api);
    expect(connection.status).toBe("active");
    expect(connection.recentRuns[0].outcome).toBe("success");
  });
});

describe("Garmin notices about withdrawn or changed access", () => {
  it("checks the grant before believing a notice, and records what it found", async () => {
    const { api, userId } = await t.createUser("notices@example.com", [...ALL]);
    await signInAtGarmin(api, "g-notices", ["ACTIVITY_EXPORT", "HEALTH_EXPORT"]);

    // Stale notices: Garmin still knows the user, so the connection stays.
    await push({ deregistrations: [{ userId: "g-notices" }] });
    await push({ userPermissionsChange: [{ userId: "g-notices", summaryId: "old", permissions: [], changeTimeInSeconds: 1 }] });
    expect(t.jobs.failures).toEqual([]);
    expect(called(`GET ${G}/partner-gateway/rest/user/id`).length).toBeGreaterThan(1);
    expect((await connectionOf(api)).status).toBe("active");
    expect((await storedConnection(userId)).scopes).toBe("ACTIVITY_EXPORT,HEALTH_EXPORT");

    // The user switches everything off at Garmin but stays registered.
    routes = { ...routes, [`GET ${G}/partner-gateway/rest/user/permissions`]: json({ permissions: [] }) };
    await push({ userPermissionsChange: [{ userId: "g-notices", summaryId: "none", permissions: [], changeTimeInSeconds: 2 }] });
    expect((await storedConnection(userId)).scopes).toBe("");
    expect((await connectionOf(api)).status).toBe("active");
    expect((await runsOf(userId))[0]!.message).toMatch(/no new data will arrive/);

    // A real withdrawal: Garmin refuses the token.
    routes = { ...routes, [`GET ${G}/partner-gateway/rest/user/permissions`]: status(403), [`GET ${G}/partner-gateway/rest/user/id`]: status(403) };
    await push({ userPermissionsChange: [{ userId: "g-notices", summaryId: "gone", permissions: [], changeTimeInSeconds: 3 }] });
    const connection = await connectionOf(api);
    expect(connection.status).toBe("revoked");
    expect(connection.statusDetail).toMatch(/Connect again/);
    expect(connection.recentRuns[0]).toMatchObject({ trigger: "push", outcome: "failed", errorKind: "credentials" });
  });

  it("marks the connection when a deregistration notice is real", async () => {
    const { api } = await t.createUser("notices-2@example.com", [...ALL]);
    await signInAtGarmin(api, "g-notices-2", ["ACTIVITY_EXPORT"]);
    routes = { ...routes, [`GET ${G}/partner-gateway/rest/user/id`]: status(403) };
    await push({ deregistrations: [{ userId: "g-notices-2" }] });
    const connection = await connectionOf(api);
    expect(connection.status).toBe("revoked");
    expect(connection.recentRuns[0]).toMatchObject({ trigger: "push", outcome: "failed", errorKind: "credentials" });
  });
});
