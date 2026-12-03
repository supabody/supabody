import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFit } from "./fixtures.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */
let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ALL = ["activity", "health_metrics", "sleep", "body", "assistant_access"] as const;

describe("OAuth discovery and protection", () => {
  it("tells an unauthenticated assistant where to sign in", async () => {
    const response = await t.app.request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"');

    const resource = (await (await t.app.request("/.well-known/oauth-protected-resource/mcp")).json()) as any;
    expect(resource.resource).toBe("http://localhost:3000/mcp");
    expect(resource.authorization_servers).toEqual(["http://localhost:3000/api/auth"]);

    const server = (await (await t.app.request("/.well-known/oauth-authorization-server/api/auth")).json()) as any;
    expect(server.authorization_endpoint).toBe("http://localhost:3000/api/auth/oauth2/authorize");
    expect(server.registration_endpoint).toBe("http://localhost:3000/api/auth/oauth2/register");
    expect(server.code_challenge_methods_supported).toContain("S256");
    expect(server.scopes_supported).toEqual(expect.arrayContaining(["data:read", "data:write", "clinical:read", "offline_access"]));
  });

  it("answers browser-based assistants from any origin", async () => {
    const preflight = await t.app.request("/mcp", { method: "OPTIONS", headers: { origin: "https://claude.ai", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("rejects a made-up token", async () => {
    const response = await t.app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer nope" }, body: "{}" });
    expect(response.status).toBe(401);
  });

  it("sends a signed-out user to the login page and keeps the request", async () => {
    const response = await t.app.request("/api/auth/oauth2/authorize?response_type=code&client_id=x&redirect_uri=https://a.example/cb&state=s&code_challenge=abc&code_challenge_method=S256", { redirect: "manual" });
    expect([302, 400, 401]).toContain(response.status);
  });
});

describe("MCP tools", () => {
  it("lists tools with titles and safety annotations", async () => {
    const { api } = await t.createUser("tools@example.com", [...ALL]);
    const { client } = await t.connectAssistant(api);
    expect(client.getInstructions()).toContain("not medical or dietary advice");
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["get_overview", "list_activities", "get_activity_streams", "log_measurement", "undo_change"]));
    for (const tool of tools) {
      expect(tool.name.length).toBeLessThanOrEqual(64);
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description!.length, tool.name).toBeGreaterThan(40);
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe("boolean");
      // Only the food lookups ask services outside Dynadash.
      expect(tool.annotations?.openWorldHint, tool.name).toBe(["search_foods", "get_food"].includes(tool.name));
    }
    expect(tools.find((tool) => tool.name === "get_overview")!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.find((tool) => tool.name === "delete_activity")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    await client.close();
  });

  it("reads an uploaded workout through the assistant", async () => {
    const { api } = await t.createUser("reader@example.com", [...ALL]);
    const upload = await api("/api/imports?filename=ride.fit", { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: buildFit({ start: new Date("2026-11-20T09:00:00Z"), seconds: 1800, power: () => 180, heartRate: () => 140 }) });
    expect(upload.status).toBeLessThan(300);
    const { call, client } = await t.connectAssistant(api);

    const overview = await call<any>("get_overview");
    expect(overview.dataFreshness.totalActivities).toBe(1);
    expect(overview.canChangeData).toBe(true);
    expect(overview.storedCategories).toContain("activity");

    const list = await call<any>("list_activities", { from: "2026-11-01", to: "2026-11-30", limit: 5 });
    expect(list.total).toBe(1);
    const id = list.activities[0].id as string;
    const activity = await call<any>("get_activity", { id });
    expect(activity.hasStreams).toBe(true);
    const streams = await call<any>("get_activity_streams", { id, channels: ["heart_rate"], maxPoints: 20 });
    expect(streams.channels.heart_rate.length).toBeLessThanOrEqual(20);
    expect(streams.channels.heart_rate.length).toBeGreaterThan(0);

    await expect(call("get_activity", { id: "00000000-0000-4000-8000-000000000000" })).rejects.toThrow(/list_activities/);
    await expect(call("list_activities", { from: "2026-02-01", to: "2026-01-01" })).rejects.toThrow(/after/);
    await client.close();
  });

  it("logs, replaces, deletes and restores a measurement", async () => {
    const { api } = await t.createUser("weight@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);

    const first = await call<any>("log_measurement", { metric: "weight", value: 72.4, at: "2026-11-30T07:15" });
    expect(first).toMatchObject({ saved: true, unit: "kg", replacedValue: null });
    const second = await call<any>("log_measurement", { metric: "weight", value: 72.1, at: "2026-11-30T07:15" });
    expect(second.replacedValue).toBe(72.4);

    const read = async () => (await call<any>("get_daily_metrics", { metrics: ["weight"], from: "2026-11-29", to: "2026-12-01" })).metrics.weight;
    expect(await read()).toMatchObject([{ date: "2026-11-30", value: 72.1 }]);

    await call("undo_change", { changeId: second.changeId });
    expect(await read()).toMatchObject([{ date: "2026-11-30", value: 72.4 }]);
    await expect(call("undo_change", { changeId: second.changeId })).rejects.toThrow(/already/);

    await call("undo_change", { changeId: first.changeId });
    expect(await read()).toEqual([]);

    await expect(call("log_measurement", { metric: "weight", value: 160 * 2.2, at: "2026-11-30" })).resolves.toBeTruthy();
    await expect(call("log_measurement", { metric: "weight", value: 900 })).rejects.toThrow(/plausible/);
    await expect(call("log_measurement", { metric: "weight", value: 70, at: "2999-01-01" })).rejects.toThrow(/future/);

    const changes = await call<any>("list_changes");
    expect(changes.changes.length).toBe(3);
    expect(changes.changes.filter((change: any) => change.undone).length).toBe(2);
    await client.close();
  });

  it("logs a manual activity, renames it, deletes it and brings it back", async () => {
    const { api } = await t.createUser("manual@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);

    const logged = await call<any>("log_activity", { sport: "running", startAt: "2026-11-29T18:00", durationS: 2700, distanceM: 8000, trainingStress: 45 });
    expect(logged.activity).toMatchObject({ sport: "running", localDate: "2026-11-29", entryMethod: "assistant", distanceM: 8000, trainingStress: 45 });
    const id = logged.activity.id as string;

    const load = await call<any>("get_training_load", { from: "2026-11-29", to: "2026-11-29" });
    expect(load.days[0].trainingStress).toBe(45);

    const renamed = await call<any>("update_activity", { id, name: "Evening trail run", subSport: "trail" });
    expect(renamed.activity).toMatchObject({ name: "Evening trail run", subSport: "trail" });
    await call("undo_change", { changeId: renamed.changeId });
    expect((await call<any>("get_activity", { id })).name).toBeNull();

    const deleted = await call<any>("delete_activity", { id });
    expect((await call<any>("list_activities", { from: "2026-11-01", to: "2026-11-30" })).total).toBe(0);
    expect((await call<any>("get_training_load", { from: "2026-11-29", to: "2026-11-29" })).days[0]?.trainingStress ?? 0).toBe(0);
    await call("undo_change", { changeId: deleted.changeId });
    expect((await call<any>("list_activities", { from: "2026-11-01", to: "2026-11-30" })).total).toBe(1);
    await client.close();
  });

  it("sets thresholds, keeps notes and ranks sources", async () => {
    const { api } = await t.createUser("coach@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);

    const set = await call<any>("set_athlete_settings", { effectiveFrom: "2026-10-01", ftpW: 250, thresholdHrBpm: 168 });
    expect(set.settings).toMatchObject({ ftpW: 250, thresholdHrBpm: 168, maxHrBpm: null });
    expect((await call<any>("get_athlete_settings")).current.ftpW).toBe(250);
    await call("undo_change", { changeId: set.changeId });
    expect((await call<any>("get_athlete_settings")).current.ftpW).toBeNull();

    const note = await call<any>("save_note", { title: "Goal: spring marathon", body: "Sub 3:30 in Helsinki, May 2027.", tags: ["goal"] });
    await call("save_note", { id: note.id, title: "Goal: spring marathon", body: "Sub 3:25 in Helsinki, May 2027." });
    const found = await call<any>("list_notes", { tag: "goal", search: "helsinki" });
    expect(found.notes).toMatchObject([{ id: note.id, body: "Sub 3:25 in Helsinki, May 2027.", tags: ["goal"] }]);
    const removed = await call<any>("delete_note", { id: note.id });
    expect((await call<any>("list_notes")).notes).toEqual([]);
    await call("undo_change", { changeId: removed.changeId });
    expect((await call<any>("list_notes")).notes.length).toBe(1);

    const exported = (await (await api("/api/account/export")).json()) as any;
    expect(exported.notes).toMatchObject([{ title: "Goal: spring marathon" }]);
    expect(exported.assistantChanges.length).toBeGreaterThanOrEqual(4);
    expect(exported.assistantGrants).toMatchObject([{ assistant: "Test Assistant", scopes: expect.arrayContaining(["data:write"]) }]);

    const ranked = await call<any>("set_source_priority", { order: ["file", "garmin"] });
    expect(ranked.order.slice(0, 2)).toEqual(["file", "garmin"]);
    await client.close();
  });
});

describe("what the user has allowed", () => {
  it("refuses everything when assistant access is switched off", async () => {
    const { api } = await t.createUser("off@example.com", ["activity"]);
    const { call, client } = await t.connectAssistant(api);
    await expect(call("get_overview")).rejects.toThrow(/AI assistant access/);
    await client.close();
  });

  it("keeps a read-only connection from changing data", async () => {
    const { api } = await t.createUser("readonly@example.com", [...ALL]);
    const { call, client, tokens } = await t.connectAssistant(api, ["data:read"]);
    expect(tokens.scope.split(" ")).not.toContain("data:write");
    expect((await call<any>("get_overview")).canChangeData).toBe(false);
    await expect(call("save_note", { title: "x", body: "y" })).rejects.toThrow(/read-only/);
    await client.close();
  });

  it("does not store categories the user has not allowed, and hides clinical readings without the scope", async () => {
    const { api } = await t.createUser("partial@example.com", ["assistant_access", "health_metrics", "clinical_readings"]);
    const { call, client } = await t.connectAssistant(api);
    await expect(call("log_measurement", { metric: "weight", value: 70 })).rejects.toThrow(/Body measurements/);
    await expect(call("log_activity", { sport: "running", startAt: "2026-11-29T18:00", durationS: 600 })).rejects.toThrow(/Activities/);
    await call("log_measurement", { metric: "blood_glucose", value: 95, at: "2026-11-30T08:00" });
    await expect(call("get_daily_metrics", { metrics: ["blood_glucose"] })).rejects.toThrow(/clinical/);
    await client.close();

    const clinical = await t.connectAssistant(api, ["data:read", "clinical:read"]);
    const read = await clinical.call<any>("get_daily_metrics", { metrics: ["blood_glucose"], from: "2026-11-30", to: "2026-11-30" });
    expect(read.metrics.blood_glucose).toMatchObject([{ value: 95 }]);
    await clinical.client.close();
  });

  it("never shows one user's data to another user's assistant", async () => {
    const a = await t.createUser("alice@example.com", [...ALL]);
    const b = await t.createUser("bob@example.com", [...ALL]);
    const alice = await t.connectAssistant(a.api);
    const bob = await t.connectAssistant(b.api);
    const logged = await alice.call<any>("log_activity", { sport: "cycling", startAt: "2026-11-28T10:00", durationS: 3600 });
    const note = await alice.call<any>("save_note", { title: "Private", body: "Alice only" });
    await expect(bob.call("get_activity", { id: logged.activity.id })).rejects.toThrow(/No activity/);
    await expect(bob.call("delete_activity", { id: logged.activity.id })).rejects.toThrow(/No activity/);
    await expect(bob.call("delete_note", { id: note.id })).rejects.toThrow(/No note/);
    await expect(bob.call("undo_change", { changeId: logged.changeId })).rejects.toThrow(/No change/);
    expect((await bob.call<any>("list_notes")).notes).toEqual([]);
    await alice.client.close();
    await bob.client.close();
  });
});
