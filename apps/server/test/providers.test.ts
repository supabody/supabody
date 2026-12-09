import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connections, rawPayloads } from "../src/db/schema/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { buildFit, buildZip } from "./fixtures.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- API results are checked field by field */

/**
 * A stand-in for the providers' servers. Each test sets `routes`; a route answers
 * a request whose "METHOD host/path" starts with its key. Unmatched requests fail
 * the sync, so tests notice calls they did not expect.
 */
type Reply = Response | Promise<Response> | ((url: URL, init: RequestInit) => Response | Promise<Response>);
let routes: Record<string, Reply> = {};
const calls: Array<{ key: string; headers: Record<string, string>; body: string }> = [];
const providerHttp: typeof fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const key = `${init.method ?? "GET"} ${url.host}${url.pathname}`;
  calls.push({ key, headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body ? String(init.body) : "" });
  const match = Object.keys(routes).sort((a, b) => b.length - a.length).find((route) => key.startsWith(route));
  if (!match) return new Response("no such route in test", { status: 500 });
  const reply = routes[match]!;
  if (typeof reply === "function") return reply(url, init);
  // A fresh copy each time, so one canned answer can serve many requests.
  const canned = await reply;
  return new Response(canned.status === 204 ? null : await canned.clone().arrayBuffer(), { status: canned.status, headers: canned.headers });
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const count = (prefix: string) => calls.filter((call) => call.key.startsWith(prefix)).length;

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp(
    { GARMIN_CLIENT_ID: "garmin-app", GARMIN_CLIENT_SECRET: "garmin-secret", GARMIN_WEBHOOK_SECRET: "push-secret-123", GARMIN_PERSONAL_KEYS: "true", INTERVALS_CLIENT_ID: "icu-app", INTERVALS_CLIENT_SECRET: "icu-secret", INTERVALS_WEBHOOK_SECRET: "icu-hook" },
    { providerHttp },
  );
});
afterAll(() => t.stop());

const ALL = ["activity", "health_metrics", "sleep", "body"] as const;
const today = localDateInZone(new Date(), "UTC");
const day = (offset: number) => addDays(today, offset);
const at = (offset: number, time: string) => new Date(`${day(offset)}T${time}Z`);
const providerOf = async (api: any, id: string) => ((await (await api("/api/connections")).json()) as any).providers.find((provider: any) => provider.id === id);
const activitiesOf = async (api: any) => ((await (await api(`/api/data/activities?from=${day(-400)}&to=${today}`)).json()) as any).activities as any[];
const metricsOf = async (api: any, codes: string) => ((await (await api(`/api/data/metrics?codes=${codes}&from=${day(-30)}&to=${today}`)).json()) as any).metrics;

function intervalsRoutes(): Record<string, Reply> {
  const ride = buildFit({ start: at(-2, "07:00:00"), seconds: 3600, power: () => 210, heartRate: () => 148 });
  return {
    "GET intervals.icu/api/v1/athlete/0": json({ id: "i777", name: "Test" }),
    "GET intervals.icu/api/v1/athlete/i777/activities": (url) =>
      // Only the most recent window holds activities; history passes get an empty list.
      url.searchParams.get("newest")!.startsWith(today)
        ? json([
            { id: "i1001", start_date: `${day(-2)}T07:00:00Z`, start_date_local: `${day(-2)}T09:00:00`, type: "Ride", name: "Morning ride", file_type: "fit", elapsed_time: 3600, moving_time: 3550, source: "UPLOAD" },
            { id: "i1002", start_date: `${day(-1)}T16:00:00Z`, start_date_local: `${day(-1)}T18:00:00`, type: "WeightTraining", name: "Gym", elapsed_time: 2700, moving_time: 2700, calories: 310, average_heartrate: 112, icu_training_load: 25, source: "MANUAL" },
            { id: "1234567890", source: "STRAVA", _note: "STRAVA activities are not available via the API" },
          ])
        : json([]),
    "GET intervals.icu/api/v1/activity/i1001/file": new Response(gzipSync(ride), { headers: { "content-type": "application/octet-stream" } }),
    "GET intervals.icu/api/v1/athlete/i777/wellness": (url) =>
      url.searchParams.get("newest") === today
        ? json([
            { id: day(-1), weight: 71.8, restingHR: 47, hrv: 68.5, sleepSecs: 27000, sleepScore: 82, steps: 9400, bloodGlucose: 5.2, spO2: 0, readiness: 0 },
            { id: day(0), weight: 71.6, restingHR: 46 },
          ])
        : json([]),
  };
}

describe("Intervals.icu with a personal API key", () => {
  it("says so when the key is wrong, without creating a connection", async () => {
    const { api } = await t.createUser("icu-bad@example.com", [...ALL]);
    routes = { "GET intervals.icu/api/v1/athlete/0": new Response("Forbidden", { status: 403 }) };
    const response = await api("/api/connections/intervals_icu/personal", { method: "POST", body: JSON.stringify({ apiKey: "wrong" }) });
    expect(response.status).toBe(400);
    expect(((await response.json()) as any).message).toMatch(/did not accept/);
    expect((await providerOf(api, "intervals_icu")).connection).toBeNull();

    const missing = await api("/api/connections/intervals_icu/personal", { method: "POST", body: JSON.stringify({}) });
    expect(((await missing.json()) as any).message).toMatch(/API key is required/);
  });

  it("connects, imports activities and wellness, and keeps the key out of sight", async () => {
    const { api, userId } = await t.createUser("icu@example.com", [...ALL, "clinical_readings"]);
    routes = intervalsRoutes();
    calls.length = 0;
    const response = await api("/api/connections/intervals_icu/personal", { method: "POST", body: JSON.stringify({ apiKey: " my-key " }) });
    expect(response.status).toBe(200);
    expect(t.jobs.failures).toEqual([]);

    const provider = await providerOf(api, "intervals_icu");
    expect(provider.connection).toMatchObject({ mode: "personal", status: "active", statusDetail: null });
    expect(provider.connection.lastSyncedAt).toBeTruthy();
    expect(JSON.stringify(provider)).not.toContain("my-key");
    const [stored] = await t.db.select().from(connections).where(eq(connections.userId, userId));
    expect(stored!.credentials).not.toContain("my-key");
    expect(stored!.externalUserId).toBe("i777");
    expect(calls[0]!.headers.authorization).toBe(`Basic ${Buffer.from("API_KEY:my-key").toString("base64")}`);

    const activities = await activitiesOf(api);
    expect(activities.map((activity) => activity.name)).toEqual(["Gym", "Morning ride"]);

    // The data export holds what was imported, recordings included, but never the key.
    const exportText = await (await api("/api/account/export")).text();
    expect(exportText).not.toContain("my-key");
    const exported = JSON.parse(exportText);
    expect(exported.connections).toMatchObject([{ provider: "intervals_icu", credentialMode: "personal" }]);
    expect(exported.connections[0].credentials).toBeUndefined();
    expect(exported.workouts.length).toBe(2);
    expect(exported.workouts.find((workout: any) => workout.name === "Morning ride").streams.heart_rate.length).toBeGreaterThan(3000);
    expect(exported.dailyValues.some((value: any) => value.metric === "weight" && value.last === 71.8)).toBe(true);
    expect(exported.receivedPayloads.some((payload: any) => payload.kind === "wellness" && Array.isArray(payload.json))).toBe(true);
    expect(activities[0]).toMatchObject({ sport: "training", subSport: "strength_training", source: "intervals_icu", entryMethod: "manual", energyKcal: 310, trainingStress: 25, utcOffsetSeconds: 7200 });
    // The ride came from its original file, so it has the recorded detail.
    expect(activities[1]).toMatchObject({ sport: "cycling", avgPowerW: 210, avgHrBpm: 148, entryMethod: "device" });
    expect(stored && (await t.db.select().from(connections).where(eq(connections.id, stored.id)))[0]!.syncState).toMatchObject({ withheld: 1 });

    const metrics = await metricsOf(api, "weight,resting_heart_rate,hrv_rmssd,steps,sleep_duration,blood_glucose,oxygen_saturation");
    expect(metrics.weight).toMatchObject([{ date: day(-1), value: 71.8, source: "intervals_icu" }, { date: day(0), value: 71.6 }]);
    expect(metrics.steps).toMatchObject([{ date: day(-1), value: 9400 }]);
    expect(metrics.sleep_duration).toMatchObject([{ value: 27000 }]);
    expect(metrics.blood_glucose[0].value).toBeCloseTo(93.7, 1);
    // Zero means "not entered" there, so no reading is stored.
    expect(metrics.oxygen_saturation ?? []).toEqual([]);
  });

  it("does not download files again on the next sync, and walks back through history only once", async () => {
    const api = await t.signIn("icu@example.com");
    const historyPasses = count("GET intervals.icu/api/v1/athlete/i777/activities");
    // Five years in 28-day steps, plus the look-back at recent days on each pass.
    expect(historyPasses).toBeGreaterThan(60);
    calls.length = 0;
    expect((await api("/api/connections/intervals_icu/sync", { method: "POST" })).status).toBe(200);
    expect(count("GET intervals.icu/api/v1/athlete/i777/activities")).toBe(1);
    expect(count("GET intervals.icu/api/v1/activity/")).toBe(0);
    expect((await activitiesOf(api)).length).toBe(2);
  });

  it("marks the connection as needing attention when the key stops working, then disconnects", async () => {
    const api = await t.signIn("icu@example.com");
    routes = { "GET intervals.icu/": new Response("Unauthorized", { status: 401 }) };
    await api("/api/connections/intervals_icu/sync", { method: "POST" });
    const provider = await providerOf(api, "intervals_icu");
    expect(provider.connection.status).toBe("revoked");
    expect(provider.connection.statusDetail).toMatch(/Connect again/);

    expect((await api("/api/connections/intervals_icu", { method: "DELETE" })).status).toBe(200);
    expect((await providerOf(api, "intervals_icu")).connection).toBeNull();
    // Data already imported stays.
    expect((await activitiesOf(api)).length).toBe(2);
    expect((await api("/api/connections/intervals_icu", { method: "DELETE" })).status).toBe(404);
  });
});

describe("Intervals.icu sign-in (partner mode)", () => {
  it("connects through OAuth and syncs when a webhook announces a change", async () => {
    const { api, userId } = await t.createUser("icu-oauth@example.com", [...ALL]);
    const { url } = (await (await api("/api/connections/intervals_icu/authorize")).json()) as { url: string };
    const authorize = new URL(url);
    expect(authorize.origin + authorize.pathname).toBe("https://intervals.icu/oauth/authorize");
    expect(authorize.searchParams.get("client_id")).toBe("icu-app");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://localhost:3000/api/connections/intervals_icu/callback");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authorize.searchParams.get("state")!;
    expect(state).not.toContain(userId);

    routes = { ...intervalsRoutes(), "POST intervals.icu/api/oauth/token": json({ token_type: "Bearer", access_token: "icu-token", scope: "ACTIVITY:READ,WELLNESS:READ", athlete: { id: "i777" } }) };
    calls.length = 0;
    const back = await api(`/api/connections/intervals_icu/callback?code=abc&state=${encodeURIComponent(state)}`, { redirect: "manual" });
    expect(back.headers.get("location")).toBe("/settings/data-sources?connected=intervals_icu");
    expect(calls[0]!.body).toContain("client_secret=icu-secret");
    expect(calls[0]!.body).toContain("code_verifier=");
    expect(calls.find((call) => call.key.includes("/activities"))!.headers.authorization).toBe("Bearer icu-token");
    expect((await providerOf(api, "intervals_icu")).connection).toMatchObject({ mode: "partner", status: "active" });
    expect((await activitiesOf(api)).length).toBe(2);

    calls.length = 0;
    const refused = await t.app.request("/api/webhooks/intervals_icu", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: "guess", events: [{ athlete_id: "i777", type: "ACTIVITY_UPLOADED" }] }) });
    expect(refused.status).toBe(404);
    expect(calls.length).toBe(0);
    const accepted = await t.app.request("/api/webhooks/intervals_icu", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: "icu-hook", events: [{ athlete_id: "i777", type: "ACTIVITY_UPLOADED" }, { athlete_id: "i999" }] }) });
    expect(accepted.status).toBe(200);
    expect(count("GET intervals.icu/api/v1/athlete/i777/activities")).toBe(1);
  });

  it("rejects a callback that was started by someone else, declined, or tampered with", async () => {
    const alice = await t.createUser("icu-alice@example.com", [...ALL]);
    const mallory = await t.createUser("icu-mallory@example.com", [...ALL]);
    const { url } = (await (await alice.api("/api/connections/intervals_icu/authorize")).json()) as { url: string };
    const state = new URL(url).searchParams.get("state")!;
    routes = { "POST intervals.icu/api/oauth/token": json({ access_token: "x", athlete: { id: "i1" } }) };
    for (const query of [`code=abc&state=${encodeURIComponent(state)}`, "code=abc&state=forged"]) {
      const response = await mallory.api(`/api/connections/intervals_icu/callback?${query}`, { redirect: "manual" });
      expect(response.headers.get("location")).toMatch(/^\/settings\/data-sources\?error=/);
    }
    const declined = await alice.api(`/api/connections/intervals_icu/callback?error=access_denied&state=${encodeURIComponent(state)}`, { redirect: "manual" });
    expect(decodeURIComponent(declined.headers.get("location")!)).toMatch(/declined/);
    expect((await providerOf(mallory.api, "intervals_icu")).connection).toBeNull();
    expect((await providerOf(alice.api, "intervals_icu")).connection).toBeNull();
  });
});

const jwt = (expiresInSeconds: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expiresInSeconds })).toString("base64url")}.s`;

describe("Garmin with a Personal API key", () => {
  const P = "personal.connectapi.garmin.com";
  function garminRoutes(): Record<string, Reply> {
    const run = buildFit({ start: at(-1, "06:00:00"), seconds: 1800, sport: "running", heartRate: () => 155 });
    const recent = (url: URL) => (url.searchParams.get("endDate") ?? url.pathname.split("/").at(-1)) === today;
    return {
      [`POST ${P}/personalapitoken-service/personal-api/personal-api-key/token`]: () => new Response(jwt(86_400), { headers: { "content-type": "text/plain" } }),
      [`GET ${P}/activitylist-service/activities/search/activities`]: (url) =>
        recent(url)
          ? json([
              { activityId: 9001, activityName: "Morning Run", startTimeGMT: `${day(-1)} 06:00:00`, startTimeLocal: `${day(-1)} 08:00:00`, activityType: { typeKey: "running" }, duration: 1800, elapsedDuration: 1800 },
              { activityId: 9002, activityName: "Pool", startTimeGMT: `${day(-3)} 17:00:00`, startTimeLocal: `${day(-3)} 19:00:00`, activityType: { typeKey: "lap_swimming" }, duration: 2400, elapsedDuration: 2500, distance: 1500, poolLength: 25, calories: 420, manualActivity: true },
            ])
          : json([]),
      [`GET ${P}/download-service/files/activity/9001`]: new Response(buildZip([{ name: "9001_ACTIVITY.fit", data: run }]), { headers: { "content-type": "application/x-zip-compressed" } }),
      [`GET ${P}/download-service/files/activity/9002`]: new Response("", { status: 404 }),
      [`GET ${P}/usersummary-service/v2/dailysummaries`]: (url) =>
        recent(url)
          ? json({ data: [{ calendarDate: day(-1), movement: { steps: { value: 11250, distanceInMeters: 8600 }, floorsAscended: { value: 12 } }, calories: { burnedActive: 640, burnedResting: 1720, burnedTotal: 2360 }, heartRate: { restingValue: 45 }, intensityMinutes: { moderate: 20, vigorous: 35 }, stress: { avgLevel: 28, maxLevel: 81 }, bodyBattery: { minValue: 22, maxValue: 96, chargedValue: 70, drainedValue: 74 }, respiration: { avgValue: 14 }, pulseOx: {} }] })
          : json({ data: [] }),
      [`GET ${P}/sleep-service/sleep/dailySleepSummariesByDate`]: (url) =>
        recent(url)
          ? json([{ id: 555, calendarDate: day(-1), sleepStartTimestampGMT: at(-2, "21:30:00").getTime(), sleepEndTimestampGMT: at(-1, "05:10:00").getTime(), sleepStartTimestampLocal: at(-2, "23:30:00").getTime(), sleepTimeSeconds: 26_400, deepSleepSeconds: 5400, lightSleepSeconds: 15_000, remSleepSeconds: 6000, awakeSleepSeconds: 1200, sleepScores: { overall: { value: 84 } } }])
          : json([]),
      [`GET ${P}/hrv-service/hrv/daily/`]: (url) => (recent(url) ? json({ hrvSummaries: [{ calendarDate: day(-1), lastNightAvg: 62, weeklyAvg: 60 }] }) : new Response(null, { status: 204 })),
      [`GET ${P}/weight-service/weight/all/`]: (url) => (recent(url) ? json([{ date: at(-1, "08:05:00").getTime(), timestampGMT: at(-1, "06:05:00").getTime(), calendarDate: day(-1), weight: 71_450, bodyFat: 14.2, bmi: 22.1 }]) : json([])),
      // This account has no VO2 max access: the rest of the sync must still succeed.
      [`GET ${P}/metrics-service/metrics/maxmet/daily/`]: new Response("", { status: 403 }),
    };
  }

  it("rejects a key Garmin does not accept", async () => {
    const { api } = await t.createUser("garmin-bad@example.com", [...ALL]);
    routes = { [`POST ${P}/personalapitoken-service`]: new Response("", { status: 401 }) };
    const response = await api("/api/connections/garmin/personal", { method: "POST", body: JSON.stringify({ apiKey: "nope" }) });
    expect(response.status).toBe(400);
    expect((await providerOf(api, "garmin")).connection).toBeNull();
  });

  it("imports workouts, daily health, sleep, HRV and weight", async () => {
    const { api } = await t.createUser("garmin@example.com", [...ALL]);
    routes = garminRoutes();
    calls.length = 0;
    const response = await api("/api/connections/garmin/personal", { method: "POST", body: JSON.stringify({ apiKey: "gk-1" }) });
    expect(response.status).toBe(200);
    expect(t.jobs.failures).toEqual([]);
    expect(calls[0]!.headers.authorization).toBe("ApiKey gk-1");
    // One exchange when connecting; the token is then reused for every request of the sync.
    expect(count(`POST ${P}/personalapitoken-service`)).toBe(1);
    expect(calls.find((call) => call.key.includes("/download-service/"))!.headers).toMatchObject({ accept: "*/*", authorization: expect.stringMatching(/^Bearer h\./) });

    const provider = await providerOf(api, "garmin");
    expect(provider.methods.map((method: any) => `${method.mode}:${method.kind}`)).toEqual(["partner:oauth", "personal:api_key"]);
    expect(provider.connection).toMatchObject({ mode: "personal", status: "active" });

    const activities = await activitiesOf(api);
    expect(activities).toMatchObject([
      { name: "Morning Run", sport: "running", avgHrBpm: 155, source: "garmin", entryMethod: "device" },
      { name: "Pool", sport: "swimming", subSport: "lap_swimming", distanceM: 1500, energyKcal: 420, entryMethod: "manual", utcOffsetSeconds: 7200 },
    ]);

    const metrics = await metricsOf(api, "steps,resting_heart_rate,hrv_rmssd,weight,body_fat_percentage,vigorous_intensity_time,garmin_stress_level,vo2_max");
    expect(metrics.steps).toMatchObject([{ date: day(-1), value: 11250, source: "garmin" }]);
    expect(metrics.resting_heart_rate).toMatchObject([{ value: 45 }]);
    expect(metrics.hrv_rmssd).toMatchObject([{ value: 62 }]);
    expect(metrics.weight).toMatchObject([{ date: day(-1), value: 71.45 }]);
    expect(metrics.body_fat_percentage).toMatchObject([{ value: 14.2 }]);
    expect(metrics.vigorous_intensity_time).toMatchObject([{ value: 2100 }]);
    expect(metrics.garmin_stress_level).toMatchObject([{ value: 28, max: 81 }]);
    expect(metrics.vo2_max ?? []).toEqual([]);

    const sleep = ((await (await api(`/api/data/sleep?from=${day(-3)}&to=${today}`)).json()) as any).nights;
    expect(sleep).toMatchObject([{ date: day(-1), asleepS: 26_400, deepS: 5400, remS: 6000, score: 84, utcOffsetSeconds: 7200, source: "garmin" }]);
  });

  it("gets a new token when Garmin withdraws the old one, and asks for a new key when the key has expired", async () => {
    const api = await t.signIn("garmin@example.com");
    let tokenWithdrawn = true;
    routes = {
      ...garminRoutes(),
      [`GET ${P}/activitylist-service/activities/search/activities`]: () => {
        if (!tokenWithdrawn) return json([]);
        tokenWithdrawn = false;
        return new Response("", { status: 401 });
      },
    };
    calls.length = 0;
    await api("/api/connections/garmin/sync", { method: "POST" });
    expect(count(`POST ${P}/personalapitoken-service`)).toBe(1);
    expect((await providerOf(api, "garmin")).connection.status).toBe("active");

    routes = { [`POST ${P}/personalapitoken-service`]: new Response("", { status: 401 }), [`GET ${P}/`]: new Response("", { status: 401 }) };
    await api("/api/connections/garmin/sync", { method: "POST" });
    const provider = await providerOf(api, "garmin");
    expect(provider.connection).toMatchObject({ status: "revoked" });
    // A scheduled poll leaves it alone until the user pastes a new key.
    calls.length = 0;
    await t.providers.enqueueDueSyncs();
    expect(count(`POST ${P}`) + count(`GET ${P}`)).toBe(0);
  });

  it("stores only the categories the user allows", async () => {
    const { api } = await t.createUser("garmin-partial@example.com", ["activity"]);
    routes = garminRoutes();
    await api("/api/connections/garmin/personal", { method: "POST", body: JSON.stringify({ apiKey: "gk-2" }) });
    expect((await activitiesOf(api)).length).toBe(2);
    expect(await metricsOf(api, "steps,weight,hrv_rmssd")).toEqual({ steps: [], weight: [], hrv_rmssd: [] });
    expect(((await (await api(`/api/data/sleep?from=${day(-3)}&to=${today}`)).json()) as any).nights).toEqual([]);
  });
});

describe("Garmin sign-in (partner mode) with pushed data", () => {
  const push = (body: unknown, secret = "push-secret-123") => t.app.request(`/api/webhooks/garmin/${secret}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const tokenRoute = { "POST diauth.garmin.com/di-oauth2-service/oauth/token": () => json({ access_token: `access-${count("POST diauth.garmin.com")}`, refresh_token: "refresh-1", expires_in: 86_400 }) };
  const start = Math.floor(at(-1, "06:00:00").getTime() / 1000);
  let api: Awaited<ReturnType<typeof t.signIn>>;
  let userId: string;

  it("connects through Garmin's sign-in", async () => {
    ({ api, userId } = await t.createUser("garmin-partner@example.com", [...ALL]));
    const { url } = (await (await api("/api/connections/garmin/authorize")).json()) as { url: string };
    const authorize = new URL(url);
    expect(authorize.origin + authorize.pathname).toBe("https://connect.garmin.com/oauth2Confirm");
    expect(authorize.searchParams.get("scope")).toBeNull();
    routes = { ...tokenRoute, "GET apis.garmin.com/partner-gateway/rest/user/id": json({ userId: "garmin-user-1" }), "GET apis.garmin.com/partner-gateway/rest/user/permissions": json({ permissions: ["ACTIVITY_EXPORT", "HEALTH_EXPORT"] }) };
    calls.length = 0;
    const back = await api(`/api/connections/garmin/callback?code=xyz&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`, { redirect: "manual" });
    expect(back.headers.get("location")).toBe("/settings/data-sources?connected=garmin");
    expect(calls[0]!.body).toMatch(/grant_type=authorization_code.*code_verifier=/);
    const [stored] = await t.db.select().from(connections).where(eq(connections.userId, userId));
    expect(stored).toMatchObject({ credentialMode: "partner", externalUserId: "garmin-user-1", scopes: "ACTIVITY_EXPORT,HEALTH_EXPORT", status: "active" });
    // Nothing is pulled in this mode: Garmin pushes.
    expect(calls.every((call) => !call.key.includes("personal.connectapi"))).toBe(true);
  });

  it("refuses pushes without the secret", async () => {
    expect((await push({ dailies: [{ userId: "garmin-user-1", calendarDate: day(-1), steps: 1 }] }, "wrong")).status).toBe(404);
    expect((await metricsOf(api, "steps")).steps).toEqual([]);
  });

  it("stores pushed dailies, sleep, HRV, body composition and activity summaries for the right user", async () => {
    routes = {};
    const body = {
      dailies: [
        { userId: "garmin-user-1", summaryId: "d1", calendarDate: day(-1), startTimeInSeconds: start - 6 * 3600, startTimeOffsetInSeconds: 7200, steps: 8421, distanceInMeters: 6100, activeKilocalories: 510, bmrKilocalories: 1700, restingHeartRateInBeatsPerMinute: 48, averageStressLevel: 31, maxStressLevel: 77, bodyBatteryHighestValue: 91, bodyBatteryLowestValue: 18, vigorousIntensityDurationInSeconds: 1200 },
        { userId: "someone-else", calendarDate: day(-1), steps: 99_999 },
      ],
      sleeps: [{ userId: "garmin-user-1", summaryId: "s1", calendarDate: day(-1), startTimeInSeconds: start - 8 * 3600, startTimeOffsetInSeconds: 7200, durationInSeconds: 7 * 3600, deepSleepDurationInSeconds: 5000, lightSleepDurationInSeconds: 14_000, remSleepInSeconds: 5200, awakeDurationInSeconds: 1000, overallSleepScore: { value: 79 }, sleepLevelsMap: { deep: [{ startTimeInSeconds: start - 8 * 3600, endTimeInSeconds: start - 7 * 3600 }], light: [{ startTimeInSeconds: start - 7 * 3600, endTimeInSeconds: start - 3600 + 600 }] } }],
      hrv: [{ userId: "garmin-user-1", summaryId: "h1", calendarDate: day(-1), lastNightAvg: 58 }],
      bodyComps: [{ userId: "garmin-user-1", summaryId: "b1", measurementTimeInSeconds: start, measurementTimeOffsetInSeconds: 7200, weightInGrams: 70_900, bodyFatInPercent: 13.9 }],
      activities: [{ userId: "garmin-user-1", summaryId: "a1", activityId: 4242, activityType: "TRAIL_RUNNING", activityName: "Forest loop", startTimeInSeconds: start, startTimeOffsetInSeconds: 7200, durationInSeconds: 3000, distanceInMeters: 9100, averageHeartRateInBeatsPerMinute: 151, averageRunCadenceInStepsPerMinute: 172, deviceName: "Forerunner 965" }],
      epochs: [{ userId: "garmin-user-1", steps: 12 }],
    };
    expect((await push(body)).status).toBe(200);
    expect(t.jobs.failures).toEqual([]);

    const metrics = await metricsOf(api, "steps,resting_heart_rate,hrv_rmssd,weight,vigorous_intensity_time");
    expect(metrics.steps).toMatchObject([{ date: day(-1), value: 8421, source: "garmin" }]);
    expect(metrics.hrv_rmssd).toMatchObject([{ value: 58 }]);
    expect(metrics.weight).toMatchObject([{ value: 70.9 }]);
    const nights = ((await (await api(`/api/data/sleep?from=${day(-3)}&to=${today}`)).json()) as any).nights;
    // The stage timeline runs ten minutes past the reported duration; the night ends with it.
    expect(nights).toMatchObject([{ date: day(-1), asleepS: 24_200, score: 79, inBedS: 7 * 3600 + 600 }]);
    expect(await activitiesOf(api)).toMatchObject([{ name: "Forest loop", sport: "running", subSport: "trail", distanceM: 9100, avgHrBpm: 151 }]);

    // Garmin resends on timeouts: the same payload is not processed twice, and unknown kinds are kept but not mapped.
    const before = (await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, userId))).length;
    await push(body);
    const after = await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, userId));
    expect(after.length).toBe(before);
    expect(after.find((payload) => payload.kind === "epochs")!.status).toBe("processed");
  });

  it("downloads pushed activity files from Garmin only, and adds the recorded detail to the same workout", async () => {
    const run = buildFit({ start: new Date(start * 1000), seconds: 3000, sport: "running", heartRate: () => 151 });
    routes = { "GET apis.garmin.com/wellness-api/rest/activityFile": new Response(run), "GET evil.example/": new Response(run) };
    calls.length = 0;
    await push({
      activityFiles: [
        { userId: "garmin-user-1", summaryId: "a1-file", activityId: 4242, fileType: "FIT", callbackURL: "https://apis.garmin.com/wellness-api/rest/activityFile?id=4242&token=t" },
        { userId: "garmin-user-1", summaryId: "a2-file", activityId: 4343, fileType: "FIT", callbackURL: "https://evil.example/steal?garmin.com" },
      ],
    });
    expect(t.jobs.failures).toEqual([]);
    expect(calls.map((call) => call.key)).toEqual(["GET apis.garmin.com/wellness-api/rest/activityFile"]);
    expect(calls[0]!.headers.authorization).toMatch(/^Bearer access-/);
    const activities = await activitiesOf(api);
    expect(activities.length).toBe(1);
    const detail = (await (await api(`/api/data/activities/${activities[0].id}`)).json()) as any;
    expect(detail.activity ?? detail).toMatchObject({ name: "Forest loop", hasStreams: true });
  });

  it("refreshes an expired token before using it", async () => {
    const [stored] = await t.db.select().from(connections).where(eq(connections.userId, userId));
    await t.db.update(connections).set({ credentials: stored!.credentials }).where(eq(connections.id, stored!.id));
    // Age the token by rewriting it through a disconnect-free path: push a file after forcing expiry.
    const { createSecretBox } = await import("../src/crypto.js");
    const box = createSecretBox(t.config.authSecret);
    const credentials = box.decryptJson<{ token: string; refreshToken: string; tokenExpiresAt: number }>(stored!.credentials);
    await t.db.update(connections).set({ credentials: box.encryptJson({ ...credentials, tokenExpiresAt: Date.now() - 1000 }) }).where(eq(connections.id, stored!.id));
    routes = { "POST diauth.garmin.com/di-oauth2-service/oauth/token": json({ access_token: "access-renewed", expires_in: 86_400 }), "GET apis.garmin.com/wellness-api/rest/activityFile": new Response("", { status: 410 }) };
    calls.length = 0;
    await push({ activityFiles: [{ userId: "garmin-user-1", summaryId: "a9-file", activityId: 9999, callbackURL: "https://apis.garmin.com/wellness-api/rest/activityFile?id=9999" }] });
    expect(t.jobs.failures).toEqual([]);
    expect(calls[0]!.body).toMatch(/grant_type=refresh_token.*refresh_token=refresh-1/);
    expect(calls[1]!.headers.authorization).toBe("Bearer access-renewed");
    const [after] = await t.db.select().from(connections).where(eq(connections.id, stored!.id));
    // Garmin sent no new refresh token, so the old one is kept.
    expect(box.decryptJson<{ refreshToken: string; token: string }>(after!.credentials)).toMatchObject({ token: "access-renewed", refreshToken: "refresh-1" });
  });

  it("ignores a stale deregistration notice but acts on a real one", async () => {
    routes = { "GET apis.garmin.com/partner-gateway/rest/user/id": json({ userId: "garmin-user-1" }) };
    await push({ deregistrations: [{ userId: "garmin-user-1" }] });
    expect((await providerOf(api, "garmin")).connection.status).toBe("active");

    routes = { "GET apis.garmin.com/partner-gateway/rest/user/id": new Response("", { status: 403 }) };
    await push({ deregistrations: [{ userId: "garmin-user-1", at: "later" }] });
    expect((await providerOf(api, "garmin")).connection.status).toBe("revoked");
  });

  it("tells Garmin when the user disconnects", async () => {
    routes = { "DELETE apis.garmin.com/partner-gateway/rest/user/registration": new Response(null, { status: 204 }) };
    calls.length = 0;
    expect((await api("/api/connections/garmin", { method: "DELETE" })).status).toBe(200);
    expect(calls.map((call) => call.key)).toEqual(["DELETE apis.garmin.com/partner-gateway/rest/user/registration"]);
    expect((await providerOf(api, "garmin")).connection).toBeNull();
  });
});

describe("connections API", () => {
  it("requires sign-in and knows only the supported providers", async () => {
    expect((await t.app.request("/api/connections")).status).toBe(401);
    const { api } = await t.createUser("conn@example.com");
    expect((await api("/api/connections/strava/personal", { method: "POST", body: JSON.stringify({ apiKey: "x" }) })).status).toBe(404);
    expect((await api("/api/connections/garmin/sync", { method: "POST" })).status).toBe(404);
  });

  it("offers only personal keys when the server has no partner apps configured", async () => {
    const { ADAPTERS } = await import("../src/providers/service.js");
    const { loadConfig } = await import("../src/config.js");
    const bare = loadConfig({ DATABASE_URL: "postgres://x", PUBLIC_URL: "http://localhost:3000", AUTH_SECRET: "x".repeat(40) });
    expect(ADAPTERS.garmin.methods(bare).map((method) => method.mode)).toEqual(["personal"]);
    expect(ADAPTERS.intervals_icu.methods(bare).map((method) => method.mode)).toEqual(["personal"]);
  });

  it("offers only Garmin's sign-in on a server with a Garmin app, unless personal keys are switched on", async () => {
    const { ADAPTERS } = await import("../src/providers/service.js");
    const { loadConfig } = await import("../src/config.js");
    const base = { DATABASE_URL: "postgres://x", PUBLIC_URL: "http://localhost:3000", AUTH_SECRET: "x".repeat(40), GARMIN_CLIENT_ID: "app", GARMIN_CLIENT_SECRET: "secret" };
    const modes = (env: Record<string, string>) => ADAPTERS.garmin.methods(loadConfig(env)).map((method) => method.mode);
    expect(modes(base)).toEqual(["partner"]);
    expect(modes({ ...base, GARMIN_PERSONAL_KEYS: "true" })).toEqual(["partner", "personal"]);
    const { GARMIN_CLIENT_ID: _id, GARMIN_CLIENT_SECRET: _secret, ...bare } = base;
    expect(modes({ ...bare, GARMIN_PERSONAL_KEYS: "false" })).toEqual([]);
  });
});
