import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { WORKOUT_METRICS_VERSION, backfillWorkoutMetrics } from "../src/ingest/writer.js";
import { buildFit } from "./fixtures.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */

/**
 * The plan requires athlete settings with history "so training stress for past
 * workouts stays correct". These tests pin that down: each workout is scored with
 * the thresholds in force on its own date, and setting, back-dating, correcting or
 * undoing thresholds re-scores the affected workouts and rebuilds training load.
 */
let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const today = localDateInZone(new Date(), "UTC");
const day = (daysAgo: number) => addDays(today, -daysAgo);
/** One hour at a steady 200 W and 150 bpm, so normalized power is 200 W. */
const ride = (daysAgo: number) => buildFit({ start: new Date(`${day(daysAgo)}T09:00:00Z`), seconds: 3600, power: () => 200, heartRate: () => 150, utcOffsetSeconds: 0 });

async function setUp(email: string, rides: number[]) {
  const { api, userId } = await t.createUser(email, ["activity", "assistant_access"]);
  for (const daysAgo of rides) {
    const upload = await api(`/api/imports?filename=ride-${daysAgo}.fit`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: ride(daysAgo) });
    expect(upload.status).toBeLessThan(300);
  }
  const { call, client } = await t.connectAssistant(api);
  const activityOn = async (daysAgo: number) => {
    const list = await call<any>("list_activities", { from: day(daysAgo), to: day(daysAgo) });
    return call<any>("get_activity", { id: list.activities[0].id });
  };
  const loadOn = async (daysAgo: number) => (await call<any>("get_training_load", { from: day(daysAgo), to: day(daysAgo) })).days[0];
  return { userId, call, client, activityOn, loadOn };
}

/** Where the hour at 200 W falls in the seven power zones derived from an FTP. */
const zoneOf = (seconds: number[]) => seconds.findIndex((value) => value > 3000);

describe("athlete settings history", () => {
  it("scores each workout with the thresholds in force on its date", async () => {
    const { call, client, activityOn, loadOn } = await setUp("history-a@example.com", [200, 40]);
    // No thresholds yet: nothing can be scored.
    expect((await activityOn(200)).trainingStress).toBeNull();

    await call("set_athlete_settings", { effectiveFrom: day(300), ftpW: 200 });
    await call("set_athlete_settings", { effectiveFrom: day(100), ftpW: 250 });

    // The old ride keeps the FTP of its day (200 W): one hour at threshold is 100 points, in zone 4.
    const early = await activityOn(200);
    expect(early).toMatchObject({ trainingStress: 100, intensityFactor: 1, trainingStressMethod: "power" });
    expect(zoneOf(early.powerZoneSeconds)).toBe(3);
    // The recent ride is scored against 250 W: (200/250)² × 100 = 64 points, in zone 3.
    const late = await activityOn(40);
    expect(late).toMatchObject({ trainingStress: 64, intensityFactor: 0.8 });
    expect(zoneOf(late.powerZoneSeconds)).toBe(2);

    expect((await loadOn(200)).trainingStress).toBe(100);
    expect((await loadOn(40)).trainingStress).toBe(64);

    // A workout that arrives later for a past date is scored with that date's thresholds, not today's.
    const { api } = { api: await t.signIn("history-a@example.com") };
    await api("/api/imports?filename=ride-150.fit", { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: ride(150) });
    expect((await activityOn(150)).trainingStress).toBe(100);
    await client.close();
  });

  it("re-scores affected workouts and rebuilds the load series when thresholds are set back-dated, and again when that is undone", async () => {
    const { call, client, activityOn, loadOn } = await setUp("history-b@example.com", [200, 40]);
    await call("set_athlete_settings", { effectiveFrom: day(300), ftpW: 200 });
    await call("set_athlete_settings", { effectiveFrom: day(100), ftpW: 250 });
    const before = { early: await loadOn(200), dayAfter: await loadOn(199), month: await loadOn(170), late: await loadOn(40), now: await loadOn(0) };
    expect(before.early).toMatchObject({ trainingStress: 100, fitness: 2.4, fatigue: 14.3 });

    // The assistant learns of a test 250 days ago: FTP was 160 W from then until the later entry.
    const backDated = await call<any>("set_athlete_settings", { effectiveFrom: day(250), ftpW: 160 });
    const early = await activityOn(200);
    // (200/160)² × 100 = 156.25, and 200 W is now zone 6.
    expect(early).toMatchObject({ trainingStress: 156.3, intensityFactor: 1.25 });
    expect(zoneOf(early.powerZoneSeconds)).toBe(5);
    // The ride after the later entry is not affected.
    expect((await activityOn(40)).trainingStress).toBe(64);
    // The series from that day on moved: stress on the day, fitness and fatigue on the days after it.
    expect(await loadOn(200)).toMatchObject({ trainingStress: 156.3, fitness: 3.7, fatigue: 22.3 });
    expect((await loadOn(199)).form).toBeLessThan(before.dayAfter.form);
    expect((await loadOn(170)).fitness).toBeGreaterThan(before.month.fitness);

    await call("undo_change", { changeId: backDated.changeId });
    expect(await activityOn(200)).toMatchObject({ trainingStress: 100, intensityFactor: 1 });
    expect(zoneOf((await activityOn(200)).powerZoneSeconds)).toBe(3);
    expect({ early: await loadOn(200), dayAfter: await loadOn(199), month: await loadOn(170), late: await loadOn(40), now: await loadOn(0) }).toEqual(before);
    await client.close();
  });

  it("re-scores when an existing entry is corrected, and restores the old scores when the correction is undone", async () => {
    const { call, client, activityOn, loadOn } = await setUp("history-c@example.com", [200, 40]);
    await call("set_athlete_settings", { effectiveFrom: day(300), ftpW: 200 });
    await call("set_athlete_settings", { effectiveFrom: day(100), ftpW: 250, thresholdHrBpm: 165 });
    const before = { late: await activityOn(40), load: await loadOn(40), now: await loadOn(0) };

    const corrected = await call<any>("set_athlete_settings", { effectiveFrom: day(100), ftpW: 400 });
    // (200/400)² × 100 = 25, zone 1; the threshold heart rate given earlier carries over.
    expect(await activityOn(40)).toMatchObject({ trainingStress: 25, intensityFactor: 0.5 });
    expect(zoneOf((await activityOn(40)).powerZoneSeconds)).toBe(0);
    expect((await call<any>("get_athlete_settings")).current).toMatchObject({ ftpW: 400, thresholdHrBpm: 165 });
    expect((await loadOn(40)).trainingStress).toBe(25);
    // The earlier ride is before this entry and keeps its score.
    expect((await activityOn(200)).trainingStress).toBe(100);

    await call("undo_change", { changeId: corrected.changeId });
    expect(await activityOn(40)).toEqual(before.late);
    expect(await loadOn(40)).toEqual(before.load);
    expect(await loadOn(0)).toEqual(before.now);
    await client.close();
  });

  it("removing the only entry un-scores workouts, and a provider's own figure comes back into use", async () => {
    const { call, client, activityOn, loadOn } = await setUp("history-d@example.com", [30]);
    // A manual entry with the training stress the user gave and an average heart rate.
    await call("log_activity", { sport: "running", startAt: `${day(20)}T07:00:00Z`, durationS: 3600, avgHrBpm: 140, trainingStress: 55 });
    expect(await activityOn(20)).toMatchObject({ trainingStress: 55, trainingStressMethod: "provider" });

    const first = await call<any>("set_athlete_settings", { effectiveFrom: day(10), ftpW: 200, thresholdHrBpm: 160 });
    // The earliest entry also covers everything before it. Dynadash's own heart-rate figure replaces the given one.
    expect((await activityOn(30)).trainingStress).toBe(100);
    expect(await activityOn(20)).toMatchObject({ trainingStress: 76.6, trainingStressMethod: "heart_rate" });
    expect((await loadOn(20)).trainingStress).toBe(76.6);

    await call("undo_change", { changeId: first.changeId });
    expect(await activityOn(30)).toMatchObject({ trainingStress: null, trainingStressMethod: null, powerZoneSeconds: null });
    expect(await activityOn(20)).toMatchObject({ trainingStress: 55, trainingStressMethod: "provider" });
    expect((await loadOn(20)).trainingStress).toBe(55);
    expect((await loadOn(30))?.trainingStress ?? 0).toBe(0);
    await client.close();
  });

  it("scores a ride without power from the heart-rate stream, counts strength as fatigue only, and reports the ramp", async () => {
    const { api } = await t.createUser("history-hr@example.com", ["activity", "assistant_access"]);
    // One hour at a steady 170 bpm and no power meter.
    const hrOnly = buildFit({ start: new Date(`${day(3)}T09:00:00Z`), seconds: 3600, heartRate: () => 170, utcOffsetSeconds: 0 });
    expect((await api("/api/imports?filename=hr.fit", { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: hrOnly })).status).toBeLessThan(300);
    const { call, client } = await t.connectAssistant(api);
    await call("set_athlete_settings", { effectiveFrom: day(30), thresholdHrBpm: 170, maxHrBpm: 190, restingHrBpm: 50 });
    const list = await call<any>("list_activities", { from: day(3), to: day(3) });
    const ride = await call<any>("get_activity", { id: list.activities[0].id });
    // One hour at threshold heart rate is 100, from the time spent at each heart rate.
    expect(ride.trainingStressMethod).toBe("heart_rate");
    expect(ride.trainingStress).toBeGreaterThan(97);
    expect(ride.trainingStress).toBeLessThan(103);

    const before = (await call<any>("get_training_load", { from: day(1), to: day(1) })).days[0];
    await call("log_activity", { sport: "training", subSport: "strength_training", startAt: `${day(2)}T07:00:00Z`, durationS: 3600, trainingStress: 80 });
    const load = await call<any>("get_training_load", { from: day(2), to: day(1) });
    // The strength session shows in the day's stress and raises fatigue, but not fitness.
    expect(load.days[0].trainingStress).toBe(80);
    expect(load.days[1].fatigue).toBeGreaterThan(before.fatigue);
    expect(load.days[1].fitness).toBe(before.fitness);
    expect(load.ramp).toMatchObject({ status: expect.stringMatching(/^(easing|steady|building|too_fast|not_enough_data)$/) });
    await client.close();
  });

  it("suggests thresholds from recent workouts, once in check_in and always in get_athlete_settings", async () => {
    const { api } = await t.createUser("history-suggest@example.com", ["activity", "assistant_access"]);
    const { call, client } = await t.connectAssistant(api);
    await call("set_athlete_settings", { effectiveFrom: day(60), thresholdHrBpm: 160, maxHrBpm: 185 });
    await call("check_in", {});
    // 30 minutes hard: 20 minutes at 178 bpm, then a final minute at 192.
    const hard = buildFit({ start: new Date(`${day(1)}T09:00:00Z`), seconds: 1800, heartRate: (s) => (s >= 1700 && s < 1760 ? 192 : 178), utcOffsetSeconds: 0 });
    expect((await api("/api/imports?filename=hard.fit", { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: hard })).status).toBeLessThan(300);
    const settings = await call<any>("get_athlete_settings", {});
    const fields = settings.suggestions.map((suggestion: any) => suggestion.field).sort();
    expect(fields).toEqual(["maxHrBpm", "thresholdHrBpm"]);
    expect(settings.suggestions.find((suggestion: any) => suggestion.field === "maxHrBpm")).toMatchObject({ current: 185, suggested: 192 });
    expect(settings.suggestions.find((suggestion: any) => suggestion.field === "thresholdHrBpm")).toMatchObject({ current: 160, suggested: 170 });
    // check_in raises them with the workout that showed them, and not again afterwards.
    expect((await call<any>("check_in", {})).thresholdSuggestions).toHaveLength(2);
    expect((await call<any>("check_in", {})).thresholdSuggestions).toEqual([]);
    // Applied: no longer suggested.
    await call("set_athlete_settings", { effectiveFrom: day(0), thresholdHrBpm: 170, maxHrBpm: 192 });
    expect((await call<any>("get_athlete_settings", {})).suggestions).toEqual([]);
    await client.close();
  });

  it("describes each workout's shape", async () => {
    const { api } = await t.createUser("history-shape@example.com", ["activity", "assistant_access"]);
    const { call, client } = await t.connectAssistant(api);
    await call("set_athlete_settings", { effectiveFrom: day(30), ftpW: 250 });
    // 10 min easy, 5 × (4 min at 270 W, 2 min at 140 W), 10 min easy.
    const intervals = buildFit({
      start: new Date(`${day(2)}T09:00:00Z`),
      seconds: 3000,
      power: (s) => (s < 600 || s >= 2400 ? 140 : (s - 600) % 360 < 240 ? 270 : 140),
      heartRate: () => 150,
      utcOffsetSeconds: 0,
    });
    expect((await api("/api/imports?filename=intervals.fit", { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: intervals })).status).toBeLessThan(300);
    const list = await call<any>("list_activities", { from: day(2), to: day(2) });
    expect(list.activities[0].shape).toBe("5×4 min very hard, 2 min easy (50 min total)");
    const activity = await call<any>("get_activity", { id: list.activities[0].id });
    expect(activity.workIntervals).toHaveLength(5);
    expect(activity.workIntervals[0]).toMatchObject({ signal: "power", avg: 270 });
    await client.close();
  });
});

describe("catching up workouts scored by an older model", () => {
  it("recomputes load, shape and daily load once, and gets past a workout it cannot read", async () => {
    const { userId, call, client, activityOn, loadOn } = await setUp("metrics-backfill@example.com", [10, 5]);
    await call("set_athlete_settings", { effectiveFrom: day(30), ftpW: 250 });
    const fresh = await activityOn(10);
    const freshLoad = await loadOn(10);
    expect(fresh.trainingStress).toBeGreaterThan(0);
    expect(fresh.shape).toMatch(/steady/);

    // As stored by the old model: different load, no shape, an old version, and daily load built on it.
    await t.db.execute(`update workout_details set training_stress = 1, shape = null, metrics_version = 0 where event_id in (select id from events where user_id = '${userId}')`);
    await t.db.execute(`update daily_load set training_stress = 1, ctl = 0, atl = 0, tsb = 0 where user_id = '${userId}'`);
    expect((await activityOn(10)).trainingStress).toBe(1);

    expect(await backfillWorkoutMetrics(t.db, { userId, batchSize: 1 })).toBe(2);
    expect(await backfillWorkoutMetrics(t.db, { userId })).toBe(0);
    const caughtUp = await activityOn(10);
    expect(caughtUp).toMatchObject({ trainingStress: fresh.trainingStress, shape: fresh.shape });
    expect(await loadOn(10)).toMatchObject({ trainingStress: freshLoad.trainingStress, fitness: freshLoad.fitness });

    // A workout whose streams cannot be read keeps its values and is not tried again on every start.
    await t.db.execute(`update workout_details set metrics_version = 0 where event_id = '${caughtUp.id}'`);
    await t.db.execute(`update workout_streams set data = '\\x00'::bytea where event_id = '${caughtUp.id}' and channel = 'heart_rate'`);
    const errors = console.error;
    console.error = () => undefined;
    try {
      expect(await backfillWorkoutMetrics(t.db, { userId })).toBe(0);
    } finally {
      console.error = errors;
    }
    const [row] = (await t.db.execute(`select metrics_version from workout_details where event_id = '${caughtUp.id}'`)).rows as Array<{ metrics_version: number }>;
    expect(row!.metrics_version).toBe(WORKOUT_METRICS_VERSION);
    expect(await backfillWorkoutMetrics(t.db, { userId })).toBe(0);
    await client.close();
  });
});
