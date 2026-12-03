/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted on, not trusted */
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setAthleteSettings } from "../src/athlete.js";
import { buildFit, buildGpx, buildTcx, buildZip } from "./fixtures.js";
import { startTestApp } from "./harness.js";

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

type Api = Awaited<ReturnType<typeof t.signIn>>;
const upload = (api: Api, filename: string, data: Buffer) =>
  api(`/api/imports?filename=${encodeURIComponent(filename)}`, { method: "PUT", body: data, headers: { "content-type": "application/octet-stream" } });
const json = async (response: Response) => (await response.json()) as any;

const rideStart = new Date("2026-06-14T07:30:00Z");
const ride = () => buildFit({ start: rideStart, seconds: 3600, power: () => 200, heartRate: () => 150, lapsAt: [1800] });

describe("file import", () => {
  it("stores nothing when the user has not consented to activity data", async () => {
    const { api } = await t.createUser("noconsent@example.com");
    expect(await json(await upload(api, "ride.fit", ride()))).toMatchObject({ accepted: 1 });
    expect((await json(await api("/api/data/activities"))).total).toBe(0);
    const { imports } = await json(await api("/api/imports"));
    expect(imports[0]).toMatchObject({ filename: "ride.fit", status: "skipped" });
    expect(imports[0].error).toMatch(/privacy settings/);
  });

  it("imports a FIT file into an activity with summary, laps and streams", async () => {
    const { api } = await t.createUser("rider@example.com", ["activity"]);
    expect(await json(await upload(api, "ride.fit", ride()))).toEqual({ accepted: 1, alreadyImported: 0, ignored: [] });

    const list = await json(await api("/api/data/activities"));
    expect(list.total).toBe(1);
    const summary = list.activities[0];
    expect(summary).toMatchObject({
      sport: "cycling", subSport: "road", source: "file", entryMethod: "file",
      startAt: "2026-06-14T07:30:00.000Z", localDate: "2026-06-14", utcOffsetSeconds: 7200,
      elapsedTimeS: 3600, movingTimeS: 3600, distanceM: 28800, avgHrBpm: 150, avgPowerW: 200, normalizedPowerW: 200,
      avgSpeedMps: 8, energyKcal: 650,
      // No thresholds are known yet, so no training stress can be computed.
      trainingStress: null, trainingStressMethod: null,
    });

    const detail = await json(await api(`/api/data/activities/${summary.id}`));
    expect(detail.laps).toHaveLength(2);
    expect(detail.laps[1]).toMatchObject({ index: 1, elapsedTimeS: 1800, distanceM: 14400, triggerMethod: "session_end" });
    expect(detail).toMatchObject({ workKj: 720, hasStreams: true, device: "edge1040", hrZoneSeconds: null, alsoReportedBy: [] });
    expect(detail.startLat).toBeCloseTo(60.17, 4);

    const streams = await json(await api(`/api/data/activities/${summary.id}/streams?maxPoints=100`));
    expect(streams).toMatchObject({ totalSamples: 3601, samples: 100 });
    expect(streams.channels.power).toHaveLength(100);
    expect(streams.channels.power[50]).toBe(200);
    expect(streams.channels.elapsed_s[1]).toBe(36);
    expect(Object.keys(streams.channels).sort()).toEqual(["altitude", "cadence", "distance", "elapsed_s", "heart_rate", "lat", "lng", "power", "speed", "temperature"]);
  });

  it("does not import the same file twice", async () => {
    const api = await t.signIn("rider@example.com");
    expect(await json(await upload(api, "ride-copy.fit", ride()))).toMatchObject({ accepted: 0, alreadyImported: 1 });
    expect((await json(await api("/api/data/activities"))).total).toBe(1);
  });

  it("scores workouts and builds training load once thresholds are set", async () => {
    const { api, userId } = await t.createUser("rider@example.com");
    await setAthleteSettings(t.db, userId, { effectiveFrom: "2026-01-01", ftpW: 250, thresholdHrBpm: 170 });

    const [activity] = (await json(await api("/api/data/activities"))).activities;
    // One hour at a normalized power of 200 W with an FTP of 250 W: intensity 0.8, stress 0.8² × 100 = 64.
    expect(activity).toMatchObject({ trainingStress: 64, intensityFactor: 0.8, trainingStressMethod: "power" });
    const detail = await json(await api(`/api/data/activities/${activity.id}`));
    expect(detail.powerZoneSeconds).toEqual([0, 0, 3601, 0, 0, 0, 0]);
    expect(detail.hrZoneSeconds).toEqual([0, 3601, 0, 0, 0]);

    const load = await json(await api("/api/data/training-load?from=2026-06-13&to=2026-06-16"));
    expect(load.days.map((day: any) => [day.date, day.trainingStress])).toEqual([["2026-06-14", 64], ["2026-06-15", 0], ["2026-06-16", 0]]);
    expect(load.days[0]).toMatchObject({ fitness: 1.5, fatigue: 9.1, form: 0 });
    expect(load.days[1].form).toBe(-7.6);
    expect(load.bySport).toEqual([{ sport: "cycling", count: 1, distanceM: 28800, movingTimeS: 3600, trainingStress: 64 }]);

    const settings = await json(await api("/api/data/athlete-settings"));
    expect(settings.current).toMatchObject({ ftpW: 250, thresholdHrBpm: 170, effectiveFrom: "2026-01-01", powerZoneUpperBoundsW: [138, 188, 225, 263, 300, 375] });
  });

  it("links the same workout arriving from a second source instead of counting it twice", async () => {
    const api = await t.signIn("rider@example.com");
    // A GPX export of the same ride, from another app.
    await upload(api, "same-ride.gpx", buildGpx({ start: new Date(rideStart.getTime() + 20_000), seconds: 3500, type: "cycling", name: "Sunday ride" }));
    const list = await json(await api("/api/data/activities"));
    expect(list.total).toBe(1);
    const detail = await json(await api(`/api/data/activities/${list.activities[0].id}`));
    expect(detail.alsoReportedBy).toHaveLength(1);
    expect(detail.alsoReportedBy[0]).toMatchObject({ source: "file", primary: false });
    // Training load still counts the ride once.
    const load = await json(await api("/api/data/training-load?from=2026-06-14&to=2026-06-14"));
    expect(load.days[0].trainingStress).toBe(64);
  });

  it("assigns a workout to the local calendar day, not the UTC day", async () => {
    const { api } = await t.createUser("night@example.com", ["activity"]);
    // 23:30 UTC on the 1st is 01:30 on the 2nd at UTC+2.
    await upload(api, "late.fit", buildFit({ start: new Date("2026-07-01T23:30:00Z"), seconds: 600, sport: "running", utcOffsetSeconds: 7200 }));
    // A GPX has no offset, so the profile's time zone decides: 20:00 in Los Angeles is still the 3rd.
    await api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: "America/Los_Angeles" }) });
    await upload(api, "evening.gpx", buildGpx({ start: new Date("2026-07-04T03:00:00Z"), seconds: 600 }));
    const { activities } = await json(await api("/api/data/activities"));
    expect(activities.map((a: any) => [a.sport, a.localDate])).toEqual([["running", "2026-07-03"], ["running", "2026-07-02"]]);
  });

  it("unpacks archives, including nested ones and gzipped files, and reports what it ignored", async () => {
    const { api } = await t.createUser("archive@example.com", ["activity"]);
    const inner = buildZip([{ name: "DI_CONNECT/UploadedFiles/a.tcx", data: buildTcx({ start: new Date("2026-05-02T10:00:00Z"), seconds: 400 }) }]);
    const archive = buildZip([
      { name: "export/ride.fit", data: buildFit({ start: new Date("2026-05-01T10:00:00Z"), seconds: 300 }) },
      { name: "export/run.gpx.gz", data: gzipSync(buildGpx({ start: new Date("2026-05-03T10:00:00Z"), seconds: 300 })) },
      { name: "export/nested.zip", data: inner },
      { name: "export/readme.txt", data: Buffer.from("hello") },
      { name: "export/broken.fit", data: Buffer.from("this is not a fit file") },
    ]);
    expect(await json(await upload(api, "garmin-export.zip", archive))).toEqual({ accepted: 4, alreadyImported: 0, ignored: [] });
    const { activities } = await json(await api("/api/data/activities"));
    expect(activities.map((a: any) => a.localDate)).toEqual(["2026-05-03", "2026-05-02", "2026-05-01"]);
    const { imports } = await json(await api("/api/imports"));
    expect(imports.find((entry: any) => entry.filename === "broken.fit")).toMatchObject({ status: "skipped" });
    expect(imports.filter((entry: any) => entry.status === "processed")).toHaveLength(3);
    expect(t.jobs.failures).toEqual([]);
  });

  it("rejects files that are not activities and keeps users' data apart", async () => {
    const { api } = await t.createUser("other@example.com", ["activity"]);
    expect(await json(await upload(api, "notes.txt", Buffer.from("hello")))).toEqual({
      accepted: 0, alreadyImported: 0, ignored: [{ filename: "notes.txt", reason: "Not a FIT, GPX or TCX file" }],
    });
    expect((await json(await api("/api/data/activities"))).total).toBe(0);

    const rider = await t.signIn("rider@example.com");
    const [activity] = (await json(await rider("/api/data/activities"))).activities;
    expect((await api(`/api/data/activities/${activity.id}`)).status).toBe(404);
    expect((await api(`/api/data/activities/${activity.id}/streams`)).status).toBe(404);
  });
});

describe("file import in parts", () => {
  const start = (api: Api, filename: string, size: number) =>
    api("/api/imports/uploads", { method: "POST", body: JSON.stringify({ filename, size }), headers: { "content-type": "application/json" } });
  const part = (api: Api, id: string, offset: number, data: Buffer) =>
    api(`/api/imports/uploads/${id}?offset=${offset}`, { method: "PUT", body: data, headers: { "content-type": "application/octet-stream" } });
  const finish = (api: Api, id: string) => api(`/api/imports/uploads/${id}/finish`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });

  it("imports a file sent in several parts, going on from where the server says after a part crossed another", async () => {
    const { api } = await t.createUser("parts@example.com", ["activity"]);
    const archive = buildZip([{ name: "export/ride.fit", data: ride() }]);
    const created = await start(api, "export.zip", archive.length);
    expect(created.status).toBe(201);
    const { id, partBytes } = await json(created);
    expect(partBytes).toBe(32 * 1024 * 1024);

    const third = Math.ceil(archive.length / 3);
    expect(await json(await part(api, id, 0, archive.subarray(0, third)))).toEqual({ received: third });
    // Sent again after a lost answer: refused, with where to go on from.
    const repeated = await part(api, id, 0, archive.subarray(0, third));
    expect(repeated.status).toBe(409);
    expect(await json(repeated)).toEqual({ error: "offset_mismatch", received: third });
    // Finishing early is refused and keeps what arrived.
    expect((await finish(api, id)).status).toBe(409);
    expect(await json(await api(`/api/imports/uploads/${id}`))).toEqual({ received: third, size: archive.length });

    await part(api, id, third, archive.subarray(third, 2 * third));
    // More than the file's declared size is refused and leaves the file as it was.
    expect((await part(api, id, 2 * third, Buffer.concat([archive.subarray(2 * third), Buffer.from("extra")]))).status).toBe(413);
    expect(await json(await part(api, id, 2 * third, archive.subarray(2 * third)))).toEqual({ received: archive.length });

    expect(await json(await finish(api, id))).toEqual({ accepted: 1, alreadyImported: 0, ignored: [] });
    expect((await json(await api("/api/data/activities"))).total).toBe(1);
    // Finished uploads are gone.
    expect((await api(`/api/imports/uploads/${id}`)).status).toBe(404);
  });

  it("keeps uploads to their owner, refuses oversized files and limits open uploads", async () => {
    const { api: owner } = await t.createUser("owner-parts@example.com", ["activity"]);
    const { api: other } = await t.createUser("other-parts@example.com", ["activity"]);
    const { id } = await json(await start(owner, "ride.fit", 10));
    expect((await other(`/api/imports/uploads/${id}`)).status).toBe(404);
    expect((await part(other, id, 0, Buffer.alloc(10))).status).toBe(404);
    expect((await other(`/api/imports/uploads/${id}`, { method: "DELETE" })).status).toBe(404);
    expect((await owner("/api/imports/uploads/not-an-id")).status).toBe(404);

    expect((await start(owner, "huge.zip", 5 * 1024 ** 3)).status).toBe(400);
    expect((await part(owner, id, -1, Buffer.alloc(1))).status).toBe(400);

    await start(owner, "b.fit", 10);
    await start(owner, "c.fit", 10);
    const fourth = await start(owner, "d.fit", 10);
    expect(fourth.status).toBe(429);
    expect(await json(fourth)).toMatchObject({ error: "too_many_uploads" });
    expect(await json(await owner(`/api/imports/uploads/${id}`, { method: "DELETE" }))).toEqual({ ok: true });
    expect((await start(owner, "d.fit", 10)).status).toBe(201);
  });
});
