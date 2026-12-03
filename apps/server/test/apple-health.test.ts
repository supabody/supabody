import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto.js";
import { appleHealthLinks, appleHealthSentDays, connections, rawPayloads, syncRuns } from "../src/db/schema/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { createIngestContext, writeBatch } from "../src/ingest/writer.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- API results are checked field by field */

let t: Awaited<ReturnType<typeof startTestApp>>;
// Behind a trusted proxy each test can come from its own address, so the per-address limits do not mix.
beforeAll(async () => {
  t = await startTestApp({ TRUST_PROXY: "true" });
});
afterAll(() => t.stop());

const ALL = ["activity", "health_metrics", "sleep", "body", "nutrition", "assistant_access"] as const;
const today = localDateInZone(new Date(), "UTC");
const day = (offset: number) => addDays(today, offset);
let addresses = 0;
const newAddress = () => `203.0.113.${++addresses}`;

/** Calls the Shortcut API the way the Shortcut does: a bearer token and a Text body. */
function shortcut(token: string | null, address = newAddress()) {
  return async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await t.app.request(`/api/apple-health${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", "x-forwarded-for": address },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { status: response.status, headers: response.headers, text: await response.clone().text(), json: (await response.json()) as any };
  };
}

async function connect(email: string, consents: readonly (typeof ALL)[number][] = ALL) {
  const user = await t.createUser(email, [...consents]);
  const created = (await (await user.api("/api/connections/apple_health/token", { method: "POST" })).json()) as any;
  return { ...user, token: created.newToken as string, call: shortcut(created.newToken) };
}
const providerOf = async (api: any) => ((await (await api("/api/connections")).json()) as any).providers.find((provider: any) => provider.id === "apple_health");
const metricsOf = async (api: any, codes: string) => ((await (await api(`/api/data/metrics?codes=${codes}&from=${day(-30)}&to=${day(1)}`)).json()) as any).metrics;

/** The body the Shortcut's Text action builds: three days, newest first, figures as it writes them. */
const recorded = () => ({
  tz: "UTC",
  days: [
    { date: today, active_kcal: 412, steps: 6120, weight_kg: "70,4", body_fat_pct: 18.5, resting_hr: 52 },
    { date: day(-1), active_kcal: 655, steps: 11230, resting_kcal: 1640 },
    { date: day(-2), active_kcal: 0, steps: 0 },
  ],
});

describe("Apple Health: the sync token", () => {
  it("needs a signed-in user to manage it", async () => {
    for (const [path, method] of [["/api/connections/apple_health", "GET"], ["/api/connections/apple_health/token", "POST"], ["/api/connections/apple_health/nutrition", "PUT"]] as const) {
      expect((await t.app.request(path, { method })).status).toBe(401);
    }
  });

  it("is listed as a data source that is connected with a token", async () => {
    const user = await t.createUser("ah-list@example.com", [...ALL]);
    const provider = await providerOf(user.api);
    expect(provider).toMatchObject({ name: "Apple Health", methods: [{ mode: "personal", kind: "sync_token" }], connection: null });
    const status = (await (await user.api("/api/connections/apple_health")).json()) as any;
    expect(status).toMatchObject({ token: null, nutrition: { enabled: false, includeWater: false, sentThrough: null, allowed: true } });
    expect(status.urls).toEqual({ sync: "http://localhost:3000/api/apple-health/sync", nutrition: "http://localhost:3000/api/apple-health/nutrition", nutritionAck: "http://localhost:3000/api/apple-health/nutrition/ack" });
  });

  it("is shown once, stored only as a hash, and replaced by a new one", async () => {
    const user = await t.createUser("ah-token@example.com", [...ALL]);
    const response = await user.api("/api/connections/apple_health/token", { method: "POST" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const created = (await response.json()) as any;
    expect(created.newToken).toMatch(/^ddah_[A-Za-z0-9_-]{43}$/);
    expect(created.token).toMatchObject({ lastUsedAt: null, expired: false });
    // 90 days from now.
    expect(Math.round((Date.parse(created.token.expiresAt) - Date.now()) / 86_400_000)).toBe(90);

    const [link] = await t.db.select().from(appleHealthLinks).where(eq(appleHealthLinks.userId, user.userId));
    expect(link!.tokenHash).toBe(sha256Hex(created.newToken));
    expect(JSON.stringify(link)).not.toContain(created.newToken);
    const [connection] = await t.db.select().from(connections).where(eq(connections.userId, user.userId));
    expect(connection).toMatchObject({ provider: "apple_health", credentialMode: "personal", status: "active", externalUserId: null });
    expect(connection!.credentials).not.toContain(created.newToken);
    expect((await providerOf(user.api)).connection).toMatchObject({ status: "active", mode: "personal" });

    // Nothing returns the token afterwards.
    for (const path of ["/api/connections/apple_health", "/api/connections", "/api/account/export"]) expect(await (await user.api(path)).text()).not.toContain(created.newToken);

    expect((await shortcut(created.newToken)("/sync", recorded())).status).toBe(200);
    const replaced = (await (await user.api("/api/connections/apple_health/token", { method: "POST" })).json()) as any;
    expect(replaced.newToken).not.toBe(created.newToken);
    expect((await shortcut(created.newToken)("/sync", recorded())).json).toMatchObject({ ok: false, error: "invalid_token" });
    expect((await shortcut(replaced.newToken)("/sync", recorded())).json.ok).toBe(true);
    // Still one connection, and its history survived the replacement.
    expect(await t.db.select().from(connections).where(eq(connections.userId, user.userId))).toHaveLength(1);
    expect((await providerOf(user.api)).connection.recentRuns).toHaveLength(2);
  });

  it("is refused when missing, malformed, unknown or expired, in a form the Shortcut can show", async () => {
    const user = await connect("ah-auth@example.com");
    const assistant = await t.connectAssistant(user.api);
    for (const token of [null, "", "nonsense", assistant.tokens.access_token, `ddah_${"A".repeat(43)}`, `${user.token}x`]) {
      const refused = await shortcut(token)("/sync", recorded());
      expect(refused.status).toBe(401);
      expect(refused.json).toEqual({ ok: false, error: "invalid_token", message: "This sync token does not work. Create a new one in Supabody under Settings → Data sources and put it into the shortcut." });
      expect(refused.headers.get("www-authenticate")).toContain("invalid_token");
      expect(refused.headers.get("cache-control")).toBe("no-store");
      expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    }
    await t.db.update(appleHealthLinks).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(appleHealthLinks.userId, user.userId));
    expect((await user.call("/sync", recorded())).status).toBe(401);
    expect(((await (await user.api("/api/connections/apple_health")).json()) as any).token.expired).toBe(true);
  });

  it("opens nothing but the sync", async () => {
    const user = await connect("ah-scope@example.com");
    const bearer = { authorization: `Bearer ${user.token}` };
    for (const path of ["/api/account", "/api/account/export", "/api/profile", "/api/connections", "/api/connections/apple_health", "/api/data/metrics?codes=weight", "/api/data/nutrition/days"]) {
      expect((await t.app.request(path, { headers: bearer })).status).toBe(401);
    }
    expect((await t.app.request("/api/connections/apple_health/token", { method: "POST", headers: bearer })).status).toBe(401);
    const mcp = await t.app.request("/mcp", { method: "POST", headers: { ...bearer, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(mcp.status).toBe(401);
    // Unknown addresses under the Shortcut API answer in its own form.
    expect((await user.call("/status")).json).toMatchObject({ ok: false, error: "not_found" });
    expect((await user.call("/sync")).json).toMatchObject({ ok: false, error: "not_found" });
  });

  it("notes when it was last used and moves its expiry on, at most hourly", async () => {
    const user = await connect("ah-touch@example.com");
    const old = new Date(Date.now() - 30 * 86_400_000);
    await t.db.update(appleHealthLinks).set({ tokenCreatedAt: old, expiresAt: new Date(Date.now() + 86_400_000) }).where(eq(appleHealthLinks.userId, user.userId));
    await user.call("/sync", recorded());
    const [first] = await t.db.select().from(appleHealthLinks).where(eq(appleHealthLinks.userId, user.userId));
    expect(Date.now() - first!.lastUsedAt!.getTime()).toBeLessThan(10_000);
    expect(Math.round((first!.expiresAt.getTime() - Date.now()) / 86_400_000)).toBe(90);
    await user.call("/sync", recorded());
    const [second] = await t.db.select().from(appleHealthLinks).where(eq(appleHealthLinks.userId, user.userId));
    expect(second!.lastUsedAt).toEqual(first!.lastUsedAt);
  });

  it("stops working when the connection is removed, and takes its records along", async () => {
    const user = await connect("ah-revoke@example.com");
    await user.api("/api/connections/apple_health/nutrition", { method: "PUT", body: JSON.stringify({ enabled: true, includeWater: false, backfillDays: 7 }) });
    await user.call("/sync", recorded());
    const [connection] = await t.db.select().from(connections).where(eq(connections.userId, user.userId));
    await t.db.insert(appleHealthSentDays).values({ userId: user.userId, connectionId: connection!.id, localDate: day(-2), sentValues: { energy_kcal: 1 } });
    expect((await user.api("/api/connections/apple_health", { method: "DELETE" })).status).toBe(200);
    expect((await user.call("/sync", recorded())).status).toBe(401);
    expect(await t.db.select().from(appleHealthLinks).where(eq(appleHealthLinks.userId, user.userId))).toHaveLength(0);
    expect(await t.db.select().from(appleHealthSentDays).where(eq(appleHealthSentDays.userId, user.userId))).toHaveLength(0);
    expect((await providerOf(user.api)).connection).toBeNull();
    // What already arrived stays, as with every other source.
    expect((await metricsOf(user.api, "steps")).steps).toHaveLength(2);
  });
});

describe("Apple Health: data from the phone", () => {
  it("keeps the payload, stores day values through the writer and records the run", async () => {
    const user = await connect("ah-sync@example.com");
    const sent = await user.call("/sync", recorded());
    expect(sent.status).toBe(200);
    expect(sent.json).toEqual({ ok: true, stored: 8, through: today, skipped: [], message: "Supabody stored 8 values for 2 days." });
    // Compact JSON: the Shortcut looks for this exact text.
    expect(sent.text).toContain('"ok":true');
    expect(sent.headers.get("cache-control")).toBe("no-store");

    const metrics = await metricsOf(user.api, "active_energy,steps,weight,body_fat_percentage,resting_heart_rate,basal_energy");
    expect(metrics.active_energy).toMatchObject([{ date: day(-1), value: 655, source: "apple_health" }, { date: today, value: 412, source: "apple_health" }]);
    expect(metrics.steps.map((row: any) => row.value)).toEqual([11230, 6120]);
    expect(metrics.weight).toMatchObject([{ date: today, value: 70.4, source: "apple_health" }]);
    expect(metrics.body_fat_percentage).toMatchObject([{ date: today, value: 18.5 }]);
    expect(metrics.resting_heart_rate).toMatchObject([{ date: today, value: 52 }]);
    expect(metrics.basal_energy).toMatchObject([{ date: day(-1), value: 1640 }]);

    const payloads = await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, user.userId));
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({ provider: "apple_health", kind: "health_days", status: "processed" });
    expect((payloads[0]!.json as any)[0]).toMatchObject({ timeZone: "UTC", withheld: 0, body: { tz: "UTC", days: [{ date: day(-1), active_kcal: 655, steps: 11230, resting_kcal: 1640 }, { date: today, active_kcal: 412, steps: 6120, weight_kg: 70.4, body_fat_pct: 18.5, resting_hr: 52 }] } });

    const provider = await providerOf(user.api);
    expect(provider.connection.lastSyncedAt).not.toBeNull();
    expect(provider.connection.recentRuns).toMatchObject([{ trigger: "push", outcome: "success", records: 8, message: "The Shortcut sent 2 days." }]);
    // Neither the history nor what was kept holds the token.
    expect(JSON.stringify([await t.db.select().from(syncRuns).where(eq(syncRuns.userId, user.userId)), payloads])).not.toContain(user.token.slice(5));
  });

  it("changes nothing when the same days are sent again, and replaces a day that grew or went back", async () => {
    const user = await connect("ah-again@example.com");
    const send = (kcal: number, weight: number) => user.call("/sync", { tz: "UTC", days: [{ date: today, active_kcal: kcal, weight_kg: weight }] });
    const read = async () => {
      const metrics = await metricsOf(user.api, "active_energy,weight");
      return [metrics.active_energy.map((row: any) => row.value), metrics.weight.map((row: any) => row.value)];
    };
    await send(300, 70.4);
    await send(300, 70.4);
    expect(await read()).toEqual([[300], [70.4]]);
    expect(await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, user.userId))).toHaveLength(1);
    await send(480, 70.1);
    expect(await read()).toEqual([[480], [70.1]]);
    // The first body again: not mistaken for something already handled.
    await send(300, 70.4);
    expect(await read()).toEqual([[300], [70.4]]);
    expect(await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, user.userId))).toHaveLength(2);
    // A zero neither writes nor removes.
    await send(0, 0);
    expect(await read()).toEqual([[300], [70.4]]);
  });

  it("stores only the kinds of data the user allows, and keeps none of the rest", async () => {
    const user = await connect("ah-consent@example.com", ["health_metrics"]);
    const sent = await user.call("/sync", recorded());
    expect(sent.json).toMatchObject({ ok: true, stored: 6, message: "Supabody stored 6 values for 2 days. Storing body measurements is switched off in Supabody under Settings → Privacy and data." });
    expect(sent.json.skipped).toEqual([{ date: today, field: "weight_kg", reason: "not_allowed" }, { date: today, field: "body_fat_pct", reason: "not_allowed" }]);
    const metrics = await metricsOf(user.api, "active_energy,weight,body_fat_percentage");
    expect(metrics.active_energy).toHaveLength(2);
    expect(metrics.weight).toEqual([]);
    expect(metrics.body_fat_percentage).toEqual([]);
    const [payload] = await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, user.userId));
    expect(JSON.stringify(payload!.json)).not.toMatch(/weight_kg|body_fat_pct/);
    expect((await providerOf(user.api)).connection.recentRuns[0].message).toBe("The Shortcut sent 2 days. 2 values were not kept because that kind of data is switched off in Settings → Privacy and data.");

    const nothing = await connect("ah-consent-none@example.com", []);
    expect((await nothing.call("/sync", recorded())).json).toMatchObject({ ok: true, stored: 0, message: "Supabody stored nothing new. Storing health metrics and body measurements is switched off in Supabody under Settings → Privacy and data." });
    const [kept] = await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, nothing.userId));
    expect((kept!.json as any)[0].body.days).toEqual([]);
  });

  it("lets a better-ranked source win the same day, and the user change that", async () => {
    const user = await connect("ah-rank@example.com");
    await user.call("/sync", recorded());
    await writeBatch(await createIngestContext(t.db, user.userId, { provider: "garmin" }), { dailyValues: [{ metric: "active_energy", localDate: today, sum: 390 }, { metric: "weight", localDate: day(-1), last: 70.9 }] });
    await writeBatch(await createIngestContext(t.db, user.userId, { provider: "assistant" }), { dailyValues: [{ metric: "active_energy", localDate: day(-1), sum: 200 }] });
    const metrics = await metricsOf(user.api, "active_energy,weight");
    // Garmin outranks Apple Health; Apple Health outranks what was entered by hand.
    expect(metrics.active_energy).toMatchObject([{ date: day(-1), value: 655, source: "apple_health" }, { date: today, value: 390, source: "garmin" }]);
    expect(metrics.weight).toMatchObject([{ date: day(-1), value: 70.9, source: "garmin" }, { date: today, value: 70.4, source: "apple_health" }]);

    const assistant = await t.connectAssistant(user.api);
    const saved = await assistant.call<any>("set_source_priority", { order: ["apple_health"] });
    expect(saved.order.slice(0, 2)).toEqual(["apple_health", "garmin"]);
    expect((await metricsOf(user.api, "active_energy")).active_energy).toMatchObject([{ date: day(-1), source: "apple_health" }, { date: today, value: 412, source: "apple_health" }]);
  });

  it("refuses bodies it cannot read with a sentence to show, and stores nothing", async () => {
    const user = await connect("ah-bad@example.com");
    const bad = async (body: unknown, message: RegExp | string, status = 400, error = "bad_request") => {
      const refused = await user.call("/sync", body);
      expect(refused.status).toBe(status);
      expect(refused.json).toMatchObject({ ok: false, error });
      if (typeof message === "string") expect(refused.json.message).toBe(message);
      else expect(refused.json.message).toMatch(message);
    };
    await bad('{"tz":"UTC","days":[{"date":"2026-12-02","weight_kg":70,4}]}', /not valid JSON.*Text action/);
    await bad({ tz: "UTC" }, /^days /);
    await bad({ tz: "UTC", days: [{ date: "02.12.2026", active_kcal: 5 }] }, "days[0].date must be a date like 2026-12-02.");
    await bad({ tz: "UTC", days: [{ date: today, active_kcal: "1,234" }] }, /thousands separator/);
    await bad({ tz: "UTC", days: [{ date: today, sleep_h: 7 }] }, "days[0] has a field Supabody does not know: sleep_h.");
    await bad({ tz: "UTC", days: [{ date: today, active_kcal: 5 }], user: "someone-else" }, /does not know: user/);
    await bad({ tz: "UTC", days: Array.from({ length: 9 }, () => ({ date: today, steps: 5 })) }, "days must hold at most 8 days.");
    await bad({ tz: "UTC", days: [{ date: today, steps: 5 }], padding: "x".repeat(20_000) }, /too large/, 413, "too_large");
    expect(await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, user.userId))).toHaveLength(0);
    expect((await providerOf(user.api)).connection.recentRuns).toEqual([]);
  });

  it("limits requests per token and per address, and makes guessing tokens slow", async () => {
    const user = await connect("ah-limit@example.com");
    // Forty requests a minute with one token, from any number of addresses.
    for (let i = 0; i < 40; i++) expect((await shortcut(user.token)("/sync", { tz: "UTC", days: [{ date: today, steps: 100 + i }] })).status).toBe(200);
    const limited = await shortcut(user.token)("/sync", recorded());
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({ ok: false, error: "rate_limited" });
    expect(limited.json.message).toMatch(/^Too many requests\. Try again in \d+ seconds\.$/);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

    // Ten tokens that do not work from one address, and that address waits; others are not affected.
    const guesser = newAddress();
    for (let i = 0; i < 10; i++) expect((await shortcut(`ddah_${String(i).repeat(43)}`, guesser)("/sync", recorded())).status).toBe(401);
    expect((await shortcut(`ddah_${"z".repeat(43)}`, guesser)("/sync", recorded())).status).toBe(429);
    const other = await connect("ah-limit-other@example.com");
    expect((await shortcut(other.token, guesser)("/sync", recorded())).status).toBe(429);
    expect((await other.call("/sync", recorded())).status).toBe(200);

    // A hundred and twenty requests a minute from one address.
    const busy = newAddress();
    for (let i = 0; i < 120; i++) await shortcut(null, busy)("/nowhere");
    expect((await shortcut(other.token, busy)("/sync", recorded())).status).toBe(429);
  });

  it("counts the addresses of one IPv6 /64 as one caller, and an IPv4 address written as IPv6 as that IPv4 address", async () => {
    const user = await connect("ah-limit-v6@example.com");
    // Ten wrong tokens, each from another address of the same /64: the whole /64 waits, the next /64 does not.
    for (let i = 0; i < 10; i++) expect((await shortcut(`ddah_${String(i).repeat(43)}`, `2001:db8:77:1::${(i + 1).toString(16)}`)("/sync", recorded())).status).toBe(401);
    expect((await shortcut(user.token, "2001:db8:77:1:aaaa:bbbb:cccc:dddd")("/sync", recorded())).status).toBe(429);
    expect((await shortcut(user.token, "2001:db8:77:2::1")("/sync", recorded())).status).toBe(200);

    for (let i = 0; i < 10; i++) expect((await shortcut(`ddah_${String(i).repeat(43)}`, i % 2 ? "::ffff:198.51.100.77" : "198.51.100.77")("/sync", recorded())).status).toBe(401);
    expect((await shortcut(user.token, "::ffff:c633:644d")("/sync", recorded())).status).toBe(429);
  });
});

describe("Apple Health: nutrition totals for the phone", () => {
  const enable = (api: any, settings: Record<string, unknown>) => api("/api/connections/apple_health/nutrition", { method: "PUT", body: JSON.stringify(settings) });

  it("is off until the user switches it on, and needs nutrition data to be allowed", async () => {
    const user = await connect("ah-n-off@example.com", ["health_metrics", "assistant_access"]);
    const off = { ok: false, error: "not_enabled", message: "Writing nutrition totals to Apple Health is switched off. Switch it on in Supabody under Settings → Data sources." };
    expect((await user.call("/nutrition")).json).toEqual(off);
    expect((await user.call("/nutrition/ack", { done: true })).json).toEqual(off);
    expect((await enable(user.api, { enabled: true })).status).toBe(400);
    expect((await enable(user.api, { enabled: true, includeWater: false, backfillDays: 8 })).status).toBe(400);
    const saved = (await (await enable(user.api, { enabled: true, includeWater: false, backfillDays: 3 })).json()) as any;
    expect(saved.nutrition).toEqual({ enabled: true, includeWater: false, from: day(-3), sentThrough: null, allowed: false });
    // Switched on, but storing nutrition data is not allowed: still nothing goes out.
    expect((await user.call("/nutrition")).json).toEqual(off);

    const unconnected = await t.createUser("ah-n-none@example.com", [...ALL]);
    expect((await enable(unconnected.api, { enabled: true, includeWater: false })).status).toBe(404);
  });

  it("offers finished days once, takes confirmations, tops up a day that grew and records the run", async () => {
    const user = await connect("ah-n-flow@example.com");
    const assistant = await t.connectAssistant(user.api);
    await assistant.call("log_meal", { at: `${day(-2)}T12:30`, name: "Lunch", totals: { energyKcal: 650, proteinG: 40, carbsG: 70, fatG: 20, fibreG: 8, sugarG: 12, addedSugarG: 4, alcoholG: 10 } });
    await assistant.call("log_meal", { at: `${day(-2)}T08:00`, name: "Coffee", items: [{ name: "Coffee", energyKcal: 5, proteinG: 0, carbsG: 0, fatG: 0, caffeineMg: 95 }] });
    await assistant.call("log_water", { at: `${day(-2)}T09:00`, volumeMl: 500 });
    await assistant.call("log_meal", { at: `${today}T08:00`, name: "Breakfast", totals: { energyKcal: 400 } });
    await enable(user.api, { enabled: true, includeWater: false, backfillDays: 7 });

    const first = await user.call("/nutrition?mode=auto");
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ ok: true, time_zone: "UTC", notices: [], status: { sent_through: day(-3) } });
    // Today is never offered, sugar and alcohol never sent, water only when asked for.
    expect(first.json.entries).toEqual([
      { entry_id: `${day(-2)}:i`, date: day(-2), kind: "initial", sample_local: `${day(-2)} 12:00:00`, values: { energy_kcal: 655, protein_g: 40, carbohydrates_g: 70, fat_g: 20, fiber_g: 8, caffeine_mg: 95 }, incomplete: ["fiber_g"] },
    ]);
    expect(Date.parse(first.json.status.next_day_ready_at)).toBeGreaterThan(Date.now());
    const lease = first.json.lease_until;
    expect(Date.parse(lease) - Date.now()).toBeGreaterThan(100_000);

    // A second run while the first holds the lease is turned away.
    expect((await user.call("/nutrition")).json).toMatchObject({ ok: false, error: "busy" });

    const entry = first.json.entries[0];
    expect((await user.call("/nutrition/ack", { entries: [entry], done: false })).json).toEqual({ ok: true, applied: 1, skipped: 0 });
    expect((await user.call("/nutrition/ack", { entries: [entry], done: false })).json).toEqual({ ok: true, applied: 0, skipped: 1 });
    // The lease of another run does not end this one.
    await user.call("/nutrition/ack", { entries: [], done: true, lease_until: new Date(Date.parse(lease) - 5000).toISOString() });
    expect((await user.call("/nutrition")).json.error).toBe("busy");
    expect((await user.call("/nutrition/ack", { entries: [], done: true, lease_until: lease })).json).toEqual({ ok: true, applied: 0, skipped: 0 });

    const status = (await (await user.api("/api/connections/apple_health")).json()) as any;
    expect(status.nutrition.sentThrough).toBe(day(-2));
    const runs = (await providerOf(user.api)).connection.recentRuns;
    expect(runs).toMatchObject([{ trigger: "push", outcome: "success", records: 0, message: "Nutrition totals for 1 day were written to Apple Health." }]);

    // Nothing more to send; the lease was handed back, so this run is not turned away.
    const second = await user.call("/nutrition");
    expect(second.json).toMatchObject({ ok: true, entries: [], notices: [] });
    expect(second.json.status.sent_through >= day(-2)).toBe(true);
    await user.call("/nutrition/ack", { done: true, lease_until: second.json.lease_until });
    // A run that wrote nothing leaves no line in the history.
    expect((await providerOf(user.api)).connection.recentRuns).toHaveLength(1);

    // A snack added to that day later: the difference only, one minute on. With water switched on, water comes too.
    await assistant.call("log_meal", { at: `${day(-2)}T16:00`, name: "Snack", totals: { energyKcal: 180, proteinG: 6 } });
    await enable(user.api, { enabled: true, includeWater: true, backfillDays: 0 });
    const third = await user.call("/nutrition?mode=manual");
    expect(third.json.entries).toEqual([{ entry_id: `${day(-2)}:t1`, date: day(-2), kind: "topup", sample_local: `${day(-2)} 12:01:00`, values: { energy_kcal: 180, protein_g: 6, water_ml: 500 } }]);
    expect((await user.call("/nutrition/ack", { entries: third.json.entries, done: true, lease_until: third.json.lease_until })).json).toEqual({ ok: true, applied: 1, skipped: 0 });
    const [row] = await t.db.select().from(appleHealthSentDays).where(eq(appleHealthSentDays.userId, user.userId));
    expect(row).toMatchObject({ localDate: day(-2), sentValues: { energy_kcal: 835, protein_g: 46, carbohydrates_g: 70, fat_g: 20, fiber_g: 8, caffeine_mg: 95, water_ml: 500 }, topUps: 1, offers: 0 });

    // A meal removed afterwards: a notice, no entry, and only once.
    const meals = await assistant.call<any>("list_meals", { from: day(-2), to: day(-2) });
    await assistant.call("delete_meal", { id: meals.meals.find((meal: any) => meal.name === "Lunch").id });
    const fourth = await user.call("/nutrition");
    expect(fourth.json.entries).toEqual([]);
    expect(fourth.json.notices).toHaveLength(1);
    expect(fourth.json.notices[0]).toMatch(/is now lower in Supabody than in Apple Health \(650 kcal Dietary Energy, .* less\)\. Health cannot lower a value\./);
    await user.call("/nutrition/ack", { done: true, lease_until: fourth.json.lease_until });
    expect((await user.call("/nutrition")).json.notices).toEqual([]);
  });

  it("refuses confirmations that were changed, and ignores days that were never offered", async () => {
    const user = await connect("ah-n-ack@example.com");
    await enable(user.api, { enabled: true, includeWater: false, backfillDays: 7 });
    const entry = (values: Record<string, unknown>, date = day(-2)) => ({ entry_id: `${date}:i`, date, values });
    const bad = async (body: unknown, message: RegExp) => {
      const refused = await user.call("/nutrition/ack", body);
      expect(refused.status).toBe(400);
      expect(refused.json).toMatchObject({ ok: false, error: "bad_request" });
      expect(refused.json.message).toMatch(message);
    };
    await bad({ entries: [entry({ water_ml: 500 })] }, /entries\[0\]\.values holds something this connection does not send/);
    await bad({ entries: [entry({ energy_kcal: 99_999 })] }, /entries\[0\]\.values/);
    await bad({ entries: [entry({ energy_kcal: "many" })] }, /entries\[0\]\.values\.energy_kcal/);
    await bad({ entries: [{ entry_id: `${day(-2)}:i`, date: day(-3), values: { energy_kcal: 5 } }] }, /entries\[0\] must be an entry from the last fetch/);
    await bad("{not json", /not valid JSON/);
    // Well-formed, but for days nothing was offered for, in the future or long ago: counted as skipped, nothing recorded.
    const ignored = await user.call("/nutrition/ack", { entries: [entry({ energy_kcal: 500 }), entry({ energy_kcal: 500 }, day(3)), entry({ energy_kcal: 500 }, day(-20))] });
    expect(ignored.json).toEqual({ ok: true, applied: 0, skipped: 3 });
    expect(await t.db.select().from(appleHealthSentDays).where(eq(appleHealthSentDays.userId, user.userId))).toHaveLength(0);
  });

  it("starts with today when no past days are asked for, and keeps the start when a setting changes", async () => {
    const user = await connect("ah-n-start@example.com");
    const assistant = await t.connectAssistant(user.api);
    await assistant.call("log_meal", { at: `${day(-2)}T12:30`, totals: { energyKcal: 650 } });
    const saved = (await (await enable(user.api, { enabled: true, includeWater: false })).json()) as any;
    expect(saved.nutrition.from).toBe(today);
    expect((await user.call("/nutrition")).json).toMatchObject({ ok: true, entries: [], status: { sent_through: null } });
    expect(((await (await enable(user.api, { enabled: true, includeWater: true, backfillDays: 7 })).json()) as any).nutrition).toMatchObject({ from: today, includeWater: true });
    // Switching off and on again sets a new start.
    await enable(user.api, { enabled: false, includeWater: true });
    expect(((await (await enable(user.api, { enabled: true, includeWater: true, backfillDays: 7 })).json()) as any).nutrition.from).toBe(day(-7));
  });
});

describe("Apple Health: export and account deletion", () => {
  it("exports the connection without its secret, and deletes everything with the account", async () => {
    const user = await connect("ah-export@example.com");
    const assistant = await t.connectAssistant(user.api);
    await assistant.call("log_meal", { at: `${day(-2)}T12:30`, totals: { energyKcal: 650 } });
    await user.api("/api/connections/apple_health/nutrition", { method: "PUT", body: JSON.stringify({ enabled: true, includeWater: false, backfillDays: 7 }) });
    await user.call("/sync", recorded());
    const offered = await user.call("/nutrition");
    await user.call("/nutrition/ack", { entries: offered.json.entries, done: true, lease_until: offered.json.lease_until });

    const text = await (await user.api("/api/account/export")).text();
    const exported = JSON.parse(text);
    expect(exported.appleHealthSync).toMatchObject([{ sendNutrition: true, includeWater: false, nutritionFrom: day(-7) }]);
    expect(exported.appleHealthSync[0]).not.toHaveProperty("tokenHash");
    expect(text).not.toContain(sha256Hex(user.token));
    expect(text).not.toContain(user.token);
    expect(exported.appleHealthSentDays).toMatchObject([{ localDate: day(-2), sentValues: { energy_kcal: 650 }, topUps: 0 }]);
    expect(exported.connections).toMatchObject([{ provider: "apple_health" }]);
    expect(exported.syncRuns.map((run: any) => run.provider)).toEqual(["apple_health", "apple_health"]);
    expect(exported.receivedPayloads.map((payload: any) => payload.kind).sort()).toEqual(["health_days", "nutrition_sent"]);
    expect(exported.dailyValues.filter((value: any) => value.metric === "active_energy")).toHaveLength(2);

    expect((await user.api("/api/account", { method: "DELETE", body: JSON.stringify({ confirmEmail: "ah-export@example.com" }) })).status).toBe(200);
    expect(await t.db.select().from(appleHealthLinks).where(eq(appleHealthLinks.userId, user.userId))).toHaveLength(0);
    expect(await t.db.select().from(appleHealthSentDays).where(eq(appleHealthSentDays.userId, user.userId))).toHaveLength(0);
    expect(await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, user.userId))).toHaveLength(0);
    expect((await user.call("/sync", recorded())).status).toBe(401);
  });
});
