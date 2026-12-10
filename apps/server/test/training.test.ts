/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies and tool results are checked field by field */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setAthleteSettings } from "../src/athlete.js";
import { backfillWorkoutCurves } from "../src/ingest/curves.js";
import { parseActivityFile } from "../src/ingest/files/index.js";
import { addDays } from "../src/ingest/time.js";
import { createIngestContext, writeBatch } from "../src/ingest/writer.js";
import { buildFit } from "./fixtures.js";
import { buildStrengthFit } from "./fixtures-training.js";
import { startTestApp } from "./harness.js";

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

type Api = Awaited<ReturnType<typeof t.signIn>>;
const ALL = ["activity", "health_metrics", "sleep", "body", "assistant_access"] as const;
const upload = (api: Api, filename: string, data: Buffer) => api(`/api/imports?filename=${filename}`, { method: "PUT", body: data, headers: { "content-type": "application/octet-stream" } });
const json = async (response: Response) => (await response.json()) as any;

describe("signed-out access", () => {
  it("is refused on every training route", async () => {
    for (const path of ["best-efforts", "zones", "metric-trends?codes=weight", "strength", "readiness"]) {
      expect((await t.app.request(`/api/data/training/${path}`)).status, path).toBe(401);
    }
  });
});

describe("readiness for the web app", () => {
  it("says there is not enough data for a new account, and reads only the signed-in user's data", async () => {
    const { api } = await t.createUser("readiness-web@example.com", [...ALL]);
    const body = await json(await api("/api/data/training/readiness"));
    expect(body.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(body.readiness).toMatchObject({ date: body.today, status: "not_enough_data" });
    expect(body).toHaveProperty("ramp");
  });
});

describe("best efforts", () => {
  it("computes curves at import and reports the best per sport with the workout it came from", async () => {
    const { api, userId } = await t.createUser("curves@example.com", [...ALL]);
    // A steady hour at 200 W, and two days later half an hour at 250 W. Both at 8 m/s.
    await upload(api, "long.fit", buildFit({ start: new Date("2026-11-10T08:00:00Z"), seconds: 3600, power: () => 200, heartRate: () => 140 }));
    await upload(api, "hard.fit", buildFit({ start: new Date("2026-11-12T08:00:00Z"), seconds: 1800, power: () => 250, heartRate: () => 165, serial: 3_999_000_112 }));
    const list = await json(await api("/api/data/activities"));
    const hard = list.activities.find((activity: any) => activity.localDate === "2026-11-12");
    const long = list.activities.find((activity: any) => activity.localDate === "2026-11-10");

    const detail = await json(await api(`/api/data/activities/${hard.id}`));
    expect(detail.bestEfforts.powerW).toMatchObject({ 5: 250, 1200: 250, 1800: 250 });
    expect(detail.bestEfforts.powerW["3600"]).toBeUndefined();
    expect(detail.bestEfforts.paceS).toMatchObject({ 1000: 125, 10000: 1250 });
    expect(detail.strength).toEqual([]);

    const best = await json(await api("/api/data/training/best-efforts?from=2026-11-01&to=2026-11-30"));
    expect(best).toMatchObject({ from: "2026-11-01", to: "2026-11-30" });
    expect(best.sports).toHaveLength(1);
    const cycling = best.sports[0];
    expect(cycling).toMatchObject({ sport: "cycling", activities: 2 });
    expect(cycling.power.map((effort: any) => effort.durationS)).toEqual([5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600]);
    expect(cycling.power[0]).toEqual({ durationS: 5, watts: 250, activityId: hard.id, date: "2026-11-12" });
    expect(cycling.power.at(-1)).toEqual({ durationS: 3600, watts: 200, activityId: long.id, date: "2026-11-10" });
    expect(cycling.pace.find((effort: any) => effort.distanceM === 1000)).toMatchObject({ timeS: 125, speedMps: 8 });
    expect(cycling.pace.find((effort: any) => effort.distanceM === 21097.5)).toMatchObject({ activityId: long.id });

    // The date range and the sport filter narrow the result.
    expect((await json(await api("/api/data/training/best-efforts?from=2026-11-01&to=2026-11-11"))).sports[0].power[0].watts).toBe(200);
    expect((await json(await api("/api/data/training/best-efforts?from=2026-11-01&to=2026-11-30&sport=running"))).sports).toEqual([]);
    expect((await json(await api("/api/data/training/best-efforts?from=2025-01-01&to=2025-01-31"))).sports).toEqual([]);

    const { call, client } = await t.connectAssistant(api);
    const viaTool = await call<any>("get_best_efforts", { sport: "cycling", from: "2026-11-01", to: "2026-11-30" });
    expect(viaTool.sports[0].power.at(-1)).toMatchObject({ durationS: 3600, watts: 200, activityId: long.id });
    expect((await call<any>("get_best_efforts", { from: "2025-01-01", to: "2025-01-31" })).note).toMatch(/No workouts/);
    expect((await call<any>("get_activity", { id: long.id })).bestEfforts.powerW["3600"]).toBe(200);
    await expect(call("get_best_efforts", { from: "2026-12-01", to: "2026-11-01" })).rejects.toThrow(/after/);

    // A deleted workout no longer holds a best.
    await call("delete_activity", { id: hard.id });
    expect((await call<any>("get_best_efforts", { sport: "cycling", from: "2026-11-01", to: "2026-11-30" })).sports[0].power[0]).toMatchObject({ watts: 200, activityId: long.id });
    await client.close();

    // Stored workouts without curves (imported before the feature) are caught up by the backfill, once.
    await t.db.execute(`delete from workout_curves where user_id = '${userId}'`);
    expect((await json(await api("/api/data/training/best-efforts?from=2026-11-01&to=2026-11-30"))).sports).toEqual([]);
    expect(await backfillWorkoutCurves(t.db, { userId, batchSize: 1 })).toBe(2);
    expect(await backfillWorkoutCurves(t.db, { userId })).toBe(0);
    expect((await json(await api("/api/data/training/best-efforts?from=2026-11-01&to=2026-11-30"))).sports[0].power.at(-1)).toMatchObject({ durationS: 3600, watts: 200 });

    const exported = await json(await api("/api/account/export"));
    expect(exported.workoutBestEfforts).toHaveLength(2);
    expect(exported.workoutBestEfforts[0].powerW).toBeTruthy();
  });

  it("stores a recording whose samples lie hours apart without best efforts, at import and in the catch-up at start-up", async () => {
    const { api, userId } = await t.createUser("curves-sparse@example.com", [...ALL]);
    // 20 000 samples two hours apart: one value per second would be 144 million values.
    const samples = 20_000;
    const startAt = new Date("2020-01-01T00:00:00Z");
    const file = await createIngestContext(t.db, userId, { provider: "file" });
    const started = performance.now();
    const result = await writeBatch(file, {
      workouts: [
        {
          externalId: "sparse-recording",
          startAt,
          endAt: new Date(startAt.getTime() + samples * 7200_000),
          utcOffsetSeconds: 0,
          entryMethod: "device",
          sport: "cycling",
          subSport: "generic",
          summary: {},
          streams: { elapsed_s: Float64Array.from({ length: samples }, (_, index) => index * 7200), power: Float64Array.from({ length: samples }, () => 200) },
        },
      ],
    });
    expect(result.workouts.created).toBe(1);
    const stored = async () => (await t.db.execute(`select power_w, pace_s from workout_curves where user_id = '${userId}'`)).rows;
    expect(await stored()).toEqual([{ power_w: {}, pace_s: {} }]);

    await t.db.execute(`delete from workout_curves where user_id = '${userId}'`);
    expect(await backfillWorkoutCurves(t.db, { userId })).toBe(1);
    expect(await backfillWorkoutCurves(t.db, { userId })).toBe(0);
    expect(await stored()).toEqual([{ power_w: {}, pace_s: {} }]);
    expect(performance.now() - started).toBeLessThan(5000);
    expect((await json(await api("/api/data/training/best-efforts?from=2019-12-01&to=2020-02-01"))).sports).toEqual([]);
  });

  it("never shows another user's bests", async () => {
    const { api } = await t.createUser("curves-other@example.com", [...ALL]);
    expect((await json(await api("/api/data/training/best-efforts?from=2026-11-01&to=2026-11-30"))).sports).toEqual([]);
  });
});

describe("zone distribution", () => {
  it("sums zone seconds per week and month, with nulls where no workout has zones", async () => {
    const { api, userId } = await t.createUser("zones@example.com", [...ALL]);
    await setAthleteSettings(t.db, userId, { effectiveFrom: "2026-01-01", ftpW: 250, thresholdHrBpm: 170 });
    // Monday 2 Nov and Wednesday 4 Nov in one week; Tuesday 17 Nov two weeks later.
    await upload(api, "a.fit", buildFit({ start: new Date("2026-11-02T08:00:00Z"), seconds: 1200, power: () => 200, heartRate: () => 140, serial: 1 }));
    await upload(api, "b.fit", buildFit({ start: new Date("2026-11-04T08:00:00Z"), seconds: 600, power: () => 260, heartRate: () => 165, serial: 2 }));
    await upload(api, "c.fit", buildFit({ start: new Date("2026-11-17T08:00:00Z"), seconds: 900, sport: "running", subSport: "generic", heartRate: () => 150, serial: 3 }));

    const weekly = await json(await api("/api/data/training/zones?from=2026-11-02&to=2026-11-22"));
    expect(weekly).toMatchObject({ bucket: "week", sport: null });
    expect(weekly.periods.map((period: any) => period.start)).toEqual(["2026-11-02", "2026-11-09", "2026-11-16"]);
    // One sample per second from 0 to the end, so 1200 s of riding is 1201 samples. 140 bpm is zone 2 (138–151), 165 bpm zone 4; 200 W is zone 3 (188–225), 260 W zone 4.
    expect(weekly.periods[0]).toEqual({ start: "2026-11-02", activities: 2, hrZoneSeconds: [0, 1201, 0, 601, 0], powerZoneSeconds: [0, 0, 1201, 601, 0, 0, 0] });
    expect(weekly.periods[1]).toEqual({ start: "2026-11-09", activities: 0, hrZoneSeconds: null, powerZoneSeconds: null });
    expect(weekly.periods[2]).toEqual({ start: "2026-11-16", activities: 1, hrZoneSeconds: [0, 901, 0, 0, 0], powerZoneSeconds: null });

    const monthly = await json(await api("/api/data/training/zones?bucket=month&from=2026-10-15&to=2026-11-30&sport=cycling"));
    expect(monthly.periods).toEqual([
      { start: "2026-10-01", activities: 0, hrZoneSeconds: null, powerZoneSeconds: null },
      { start: "2026-11-01", activities: 2, hrZoneSeconds: [0, 1201, 0, 601, 0], powerZoneSeconds: [0, 0, 1201, 601, 0, 0, 0] },
    ]);

    const { call, client } = await t.connectAssistant(api);
    const viaTool = await call<any>("get_zone_distribution", { from: "2026-11-02", to: "2026-11-22" });
    // Weeks without workouts are left out for the assistant.
    expect(viaTool.periods.map((period: any) => period.start)).toEqual(["2026-11-02", "2026-11-16"]);
    expect(viaTool.periods[0].powerZoneSeconds).toEqual([0, 0, 1201, 601, 0, 0, 0]);
    const running = await call<any>("get_zone_distribution", { bucket: "month", sport: "running", from: "2026-11-01", to: "2026-11-30" });
    expect(running).toMatchObject({ bucket: "month", sport: "running", periods: [{ start: "2026-11-01", activities: 1, powerZoneSeconds: null }] });
    await client.close();
  });
});

describe("metric trends", () => {
  it("compares recent days with the baseline, honours source priority and never counts a missing day as zero", async () => {
    const { api, userId } = await t.createUser("trends@example.com", [...ALL, "clinical_readings"]);
    const to = "2026-11-30";
    const day = (index: number) => addDays(to, -(34 - index));
    const garmin = await createIngestContext(t.db, userId, { provider: "garmin" });
    const intervals = await createIngestContext(t.db, userId, { provider: "intervals_icu" });
    await writeBatch(garmin, {
      dailyValues: [
        // Resting heart rate: 50/51 for four weeks, then 58 for the last week.
        ...Array.from({ length: 35 }, (_, index) => ({ metric: "resting_heart_rate" as const, localDate: day(index), avg: index < 28 ? 50 + (index % 2) : 58 })),
        // HRV: a reading every other day only.
        ...Array.from({ length: 35 }, (_, index) => index).filter((index) => index % 2 === 0).map((index) => ({ metric: "hrv_rmssd" as const, localDate: day(index), avg: 60 })),
      ],
      // Sleep arrives as nights, not as a daily value: 7 h for four weeks, then 6 h.
      sleeps: Array.from({ length: 35 }, (_, index) => {
        const endAt = new Date(`${day(index)}T05:00:00Z`);
        const asleepS = index < 28 ? 25_200 + (index % 2) * 600 : 21_600;
        return { externalId: `night-${index}`, startAt: new Date(endAt.getTime() - 8 * 3600_000), endAt, utcOffsetSeconds: 0, entryMethod: "device" as const, asleepS };
      }),
    });
    // A lower-ranked source reports a wildly different resting heart rate for the same days: it must not win.
    await writeBatch(intervals, { dailyValues: Array.from({ length: 35 }, (_, index) => ({ metric: "resting_heart_rate" as const, localDate: day(index), avg: 90 })) });

    const body = await json(await api(`/api/data/training/metric-trends?codes=resting_heart_rate,hrv_rmssd,sleep_duration,weight,nonsense&from=2026-11-01&to=${to}`));
    expect(body).toMatchObject({ from: "2026-11-01", to, recentDays: 7, baselineDays: 28 });
    expect(Object.keys(body.metrics).sort()).toEqual(["hrv_rmssd", "resting_heart_rate", "sleep_duration", "weight"]);
    const rhr = body.metrics.resting_heart_rate;
    expect(rhr).toMatchObject({ unit: "/min", latest: { date: to, value: 58 }, recentAvg: 58, recentDaysWithData: 7, baselineAvg: 50.5, baselineDaysWithData: 28, delta: 7.5, status: "above_usual_range" });
    expect(rhr.usualLow).toBeCloseTo(49.99, 1);
    expect(rhr.usualHigh).toBeCloseTo(51.01, 1);
    expect(rhr.series).toHaveLength(30);
    expect(rhr.series.at(-1)).toMatchObject({ date: to, value: 58, recentAvg: 58 });
    expect(rhr.series[0]).toMatchObject({ date: "2026-11-01", value: 51 });
    expect(body.metrics.hrv_rmssd).toMatchObject({ recentAvg: 60, recentDaysWithData: 4, baselineAvg: 60, baselineDaysWithData: 14, delta: 0, status: "within_usual_range" });
    expect(body.metrics.hrv_rmssd.series.find((row: any) => row.date === "2026-11-29")).toMatchObject({ value: null });
    expect(body.metrics.sleep_duration).toMatchObject({ recentAvg: 21_600, status: "below_usual_range", latest: { date: to, value: 21_600 } });
    expect(body.metrics.weight).toMatchObject({ latest: null, recentAvg: null, baselineAvg: null, status: "not_enough_data", recentDaysWithData: 0 });
    expect(body.metrics.weight.series.every((row: any) => row.value === null && row.usualLow === null)).toBe(true);

    const { call, client } = await t.connectAssistant(api);
    const trends = await call<any>("get_metric_trends", { date: to });
    expect(Object.keys(trends.metrics).sort()).toEqual(["hrv_rmssd", "resting_heart_rate", "sleep_duration", "weight"]);
    expect(trends).toMatchObject({ date: to, recentDays: 7, baselineDays: 28 });
    expect(trends.metrics.resting_heart_rate).toMatchObject({ status: "above_usual_range", delta: 7.5, deltaPct: 14.9 });
    expect(trends.metrics.resting_heart_rate.series).toBeUndefined();
    // A week earlier the same metric was still inside its range.
    expect((await call<any>("get_metric_trends", { metrics: ["resting_heart_rate"], date: "2026-11-23" })).metrics.resting_heart_rate.status).toBe("within_usual_range");
    const sixty = await call<any>("get_metric_trends", { metrics: ["resting_heart_rate"], date: to, baselineDays: 60 });
    expect(sixty).toMatchObject({ baselineDays: 60, metrics: { resting_heart_rate: { baselineDaysWithData: 28, status: "above_usual_range" } } });

    // The user ranks Intervals.icu first: its values are now the ones compared.
    await call("set_source_priority", { order: ["intervals_icu", "garmin"] });
    expect((await call<any>("get_metric_trends", { metrics: ["resting_heart_rate"], date: to })).metrics.resting_heart_rate).toMatchObject({ recentAvg: 90, baselineAvg: 90, status: "within_usual_range" });

    await expect(call("get_metric_trends", { metrics: ["made_up"] })).rejects.toThrow(/list_metric_types/);
    await expect(call("get_metric_trends", { metrics: ["blood_glucose"] })).rejects.toThrow(/get_daily_metrics/);
    await expect(call("get_metric_trends", { date: "2999-01-01" })).rejects.toThrow(/future/);
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "get_metric_trends")!;
    expect(tool.description).not.toMatch(/diagnos|abnormal|risk|disease/i);
    await client.close();
  });
});

describe("strength training", () => {
  const strengthStart = new Date("2026-11-20T17:00:00Z");
  const strengthFile = () =>
    buildStrengthFit({
      start: strengthStart,
      sets: [
        { category: "benchPress", subtype: 1, reps: 8, weightKg: 80, durationS: 40 },
        { durationS: 90 },
        { category: "benchPress", subtype: 1, reps: 6, weightKg: 85, durationS: 35 },
        { durationS: 90 },
        { category: "pullUp", reps: 10, weightKg: 0, durationS: 30 },
        { category: "plank", durationS: 60 },
      ],
    });

  it("reads exercises and sets from a FIT file", () => {
    const [workout] = parseActivityFile("fit", strengthFile());
    expect(workout).toMatchObject({ sport: "training", subSport: "strength_training" });
    expect(workout!.strength).toEqual([
      {
        name: "Barbell bench press",
        canonicalExerciseId: "fit:bench_press:barbell_bench_press",
        sets: [
          { setType: "normal", loadType: "external", reps: 8, weightKg: 80, durationS: 40 },
          { setType: "normal", loadType: "external", reps: 6, weightKg: 85, durationS: 35 },
        ],
      },
      { name: "Pull up", canonicalExerciseId: "fit:pull_up", sets: [{ setType: "normal", loadType: "external", reps: 10, weightKg: null, durationS: 30 }] },
      { name: "Plank", canonicalExerciseId: "fit:plank", sets: [{ setType: "normal", loadType: "external", reps: null, weightKg: null, durationS: 60 }] },
    ]);
    // A file without set messages says nothing about exercises.
    expect(parseActivityFile("fit", buildFit({ start: strengthStart, seconds: 60 }))[0]!.strength).toBeUndefined();
  });

  it("imports a strength file, lets the assistant correct it, and keeps the correction on a later sync", async () => {
    const { api, userId } = await t.createUser("lifter-file@example.com", [...ALL]);
    expect(await json(await upload(api, "gym.fit", strengthFile()))).toMatchObject({ accepted: 1 });
    const { activities } = await json(await api("/api/data/activities"));
    const id = activities[0].id as string;
    const detail = await json(await api(`/api/data/activities/${id}`));
    expect(detail.strength.map((exercise: any) => [exercise.name, exercise.sets.length])).toEqual([["Barbell bench press", 2], ["Pull up", 1], ["Plank", 1]]);
    expect(detail.strength[0].sets[1]).toEqual({ setType: "normal", loadType: "external", reps: 6, weightKg: 85, rir: null, rpe: null, durationS: 35 });

    const { call, client } = await t.connectAssistant(api);
    const corrected = await call<any>("set_strength_exercises", {
      id,
      exercises: [
        { name: "Barbell bench press", canonicalExerciseId: "fit:bench_press:barbell_bench_press", sets: [{ reps: 8, weightKg: 82.5, repeat: 2 }] },
        { name: "Pull up", sets: [{ reps: 10, loadType: "bodyweight" }] },
      ],
    });
    expect(corrected).toMatchObject({ saved: true, exercises: 2, sets: 3, replaced: { exercises: 3, sets: 4 } });

    // The device delivers the same file again: the assistant's correction stays.
    const file = await createIngestContext(t.db, userId, { provider: "file" });
    const again = await writeBatch(file, { workouts: parseActivityFile("fit", strengthFile()) });
    expect(again.workouts).toEqual({ created: 0, updated: 1 });
    const kept = (await call<any>("get_activity", { id })).strength;
    expect(kept).toHaveLength(2);
    expect(kept[0].sets).toMatchObject([{ weightKg: 82.5 }, { weightKg: 82.5 }]);
    expect(kept[1].sets[0]).toMatchObject({ loadType: "bodyweight", weightKg: null });

    // Undoing the correction brings back what the watch recorded, and lets syncs replace it again.
    await call("undo_change", { changeId: corrected.changeId });
    const restored = (await call<any>("get_activity", { id })).strength;
    expect(restored.map((exercise: any) => exercise.name)).toEqual(["Barbell bench press", "Pull up", "Plank"]);
    expect(restored[0].sets[1]).toMatchObject({ reps: 6, weightKg: 85 });
    await client.close();
  });

  it("logs a strength workout, edits it, undoes both and follows progress", async () => {
    const { api } = await t.createUser("lifter@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);
    const squat = (weightKg: number) => ({ name: "Back squat", sets: [{ reps: 5, weightKg: 60, setType: "warm_up" }, { reps: 5, weightKg, repeat: 3, rpe: 8 }] });

    const first = await call<any>("log_strength_workout", { startAt: "2026-11-10T18:00", durationS: 3600, name: "Legs", exercises: [squat(100), { name: "Plank", supersetGroup: "A", sets: [{ durationS: 60, loadType: "bodyweight" }] }, { name: "Dip", supersetGroup: "A", notes: "Belt", sets: [{ reps: 8, weightKg: 10, loadType: "weighted_bodyweight", rir: 2 }] }] });
    expect(first).toMatchObject({ saved: true, localDate: "2026-11-10", exercises: 3, sets: 6 });
    expect(first.warning).toBeUndefined();
    const second = await call<any>("log_strength_workout", { startAt: "2026-11-17T18:00", durationS: 3000, exercises: [squat(105)] });

    const listed = await call<any>("list_activities", { from: "2026-11-01", to: "2026-11-30" });
    expect(listed.total).toBe(2);
    expect(listed.activities[1]).toMatchObject({ name: "Legs", sport: "training", subSport: "strength_training", entryMethod: "assistant", elapsedTimeS: 3600 });
    const activity = await call<any>("get_activity", { id: first.activityId });
    expect(activity.strength).toHaveLength(3);
    expect(activity.strength[0]).toMatchObject({ name: "Back squat", canonicalExerciseId: null, supersetGroup: null });
    expect(activity.strength[0].sets).toEqual([
      { setType: "warm_up", loadType: "external", reps: 5, weightKg: 60, rir: null, rpe: null, durationS: null },
      ...Array.from({ length: 3 }, () => ({ setType: "normal", loadType: "external", reps: 5, weightKg: 100, rir: null, rpe: 8, durationS: null })),
    ]);
    expect(activity.strength[1]).toMatchObject({ name: "Plank", supersetGroup: "A", sets: [{ reps: null, weightKg: null, durationS: 60, loadType: "bodyweight" }] });
    expect(activity.strength[2]).toMatchObject({ name: "Dip", notes: "Belt", sets: [{ reps: 8, weightKg: 10, loadType: "weighted_bodyweight", rir: 2 }] });

    // Progress: which exercises exist, then one of them over time.
    const exercises = await call<any>("get_strength_progress", { from: "2026-11-01", to: "2026-11-30" });
    expect(exercises.exercises).toEqual([
      { name: "Back squat", canonicalExerciseId: null, sessions: 2, lastDate: "2026-11-17" },
      { name: "Dip", canonicalExerciseId: null, sessions: 1, lastDate: "2026-11-10" },
      { name: "Plank", canonicalExerciseId: null, sessions: 1, lastDate: "2026-11-10" },
    ]);
    // The web app's summary: per exercise, the first, latest and best estimated one-rep max.
    const web = await json(await api("/api/data/training/strength?from=2026-11-01&to=2026-11-30"));
    expect(web.exercises[0]).toEqual({
      key: "Back squat",
      name: "Back squat",
      sessions: 2,
      lastDate: "2026-11-17",
      firstEstimate: { kg: 116.7, date: "2026-11-10" },
      latestEstimate: { kg: 122.5, date: "2026-11-17" },
      best: { kg: 122.5, date: "2026-11-17", activityId: second.activityId },
    });
    expect(web.exercises.find((exercise: any) => exercise.name === "Plank")).toMatchObject({ firstEstimate: null, best: null });
    const progress = await call<any>("get_strength_progress", { exercise: "back SQUAT", from: "2026-11-01", to: "2026-11-30" });
    expect(progress).toMatchObject({ exercise: { name: "Back squat" }, oneRepMaxFormula: "epley" });
    expect(progress.sessions).toEqual([
      { activityId: first.activityId, date: "2026-11-10", workSets: 3, totalReps: 15, bestSet: { weightKg: 100, reps: 5 }, estimatedOneRepMaxKg: 116.7, volumeKg: 1500, maxReps: 5, longestSetS: null },
      { activityId: second.activityId, date: "2026-11-17", workSets: 3, totalReps: 15, bestSet: { weightKg: 105, reps: 5 }, estimatedOneRepMaxKg: 122.5, volumeKg: 1575, maxReps: 5, longestSetS: null },
    ]);
    expect(progress.bestEstimatedOneRepMax).toEqual({ kg: 122.5, date: "2026-11-17", activityId: second.activityId, set: { weightKg: 105, reps: 5 } });
    const plank = await call<any>("get_strength_progress", { exercise: "Plank", from: "2026-11-01", to: "2026-11-30" });
    expect(plank.sessions[0]).toMatchObject({ longestSetS: 60, estimatedOneRepMaxKg: null, volumeKg: null, totalReps: null });
    expect(plank.bestEstimatedOneRepMax).toBeNull();
    await expect(call("get_strength_progress", { exercise: "Curl" })).rejects.toThrow(/without an exercise/);

    // Edit: replace the list. Undo puts the earlier list back.
    const edited = await call<any>("set_strength_exercises", { id: second.activityId, exercises: [squat(107.5), { name: "Leg press", sets: [{ reps: 12, weightKg: 180 }] }] });
    expect(edited).toMatchObject({ exercises: 2, sets: 5, replaced: { exercises: 1, sets: 4 } });
    expect((await call<any>("get_strength_progress", { exercise: "Back squat", from: "2026-11-01", to: "2026-11-30" })).sessions[1].bestSet.weightKg).toBe(107.5);
    await call("undo_change", { changeId: edited.changeId });
    const afterUndo = (await call<any>("get_activity", { id: second.activityId })).strength;
    expect(afterUndo).toHaveLength(1);
    expect(afterUndo[0].sets[1].weightKg).toBe(105);

    // Remove all exercises, and undo that too.
    const cleared = await call<any>("set_strength_exercises", { id: second.activityId, exercises: [] });
    expect((await call<any>("get_activity", { id: second.activityId })).strength).toEqual([]);
    await expect(call("set_strength_exercises", { id: second.activityId, exercises: [] })).rejects.toThrow(/nothing to remove/);
    await call("undo_change", { changeId: cleared.changeId });
    expect((await call<any>("get_activity", { id: second.activityId })).strength[0].sets).toHaveLength(4);

    // Undoing the log removes the workout from the history and from progress.
    await call("undo_change", { changeId: second.changeId });
    expect((await call<any>("list_activities", { from: "2026-11-01", to: "2026-11-30" })).total).toBe(1);
    expect((await call<any>("get_strength_progress", { exercise: "Back squat", from: "2026-11-01", to: "2026-11-30" })).sessions).toHaveLength(1);
    await expect(call("set_strength_exercises", { id: second.activityId, exercises: [squat(100)] })).rejects.toThrow(/deleted/);

    // Input that makes no sense is refused with a pointer to the fix.
    const bad = (sets: unknown[]) => call("log_strength_workout", { startAt: "2026-11-18T18:00", durationS: 600, exercises: [{ name: "Row", sets }] });
    await expect(bad([{ weightKg: 50 }])).rejects.toThrow(/reps, or durationS/);
    await expect(bad([{ reps: 5, weightKg: 20, loadType: "bodyweight" }])).rejects.toThrow(/weighted_bodyweight/);
    await expect(bad([{ reps: 5, loadType: "assisted" }])).rejects.toThrow(/needs weightKg/);
    await expect(call("log_strength_workout", { startAt: "2999-01-01T10:00", durationS: 600, exercises: [squat(100)] })).rejects.toThrow(/future/);
    await expect(call("set_strength_exercises", { id: "00000000-0000-4000-8000-000000000000", exercises: [] })).rejects.toThrow(/list_activities/);

    const changes = await call<any>("list_changes");
    expect(changes.changes.map((change: any) => change.tool)).toEqual(expect.arrayContaining(["log_strength_workout", "set_strength_exercises"]));
    const exported = await json(await api("/api/account/export"));
    expect(exported.strengthExercises).toHaveLength(4);
    expect(exported.strengthExercises.find((exercise: any) => exercise.name === "Dip").sets).toMatchObject([{ reps: 8, weightKg: 10, loadType: "weighted_bodyweight" }]);
    await client.close();
  });

  it("warns when a device already recorded the session, respects consent and keeps users apart", async () => {
    const owner = await t.createUser("lifter-dup@example.com", [...ALL]);
    await upload(owner.api, "gym.fit", strengthFile());
    const recorded = (await json(await owner.api("/api/data/activities"))).activities[0].id as string;
    const assistant = await t.connectAssistant(owner.api);
    const logged = await assistant.call<any>("log_strength_workout", { startAt: "2026-11-20T17:00:00Z", durationS: 300, exercises: [{ name: "Row", sets: [{ reps: 8, weightKg: 50 }] }] });
    expect(logged.warning).toContain(recorded);

    const other = await t.createUser("lifter-other@example.com", [...ALL]);
    const stranger = await t.connectAssistant(other.api);
    await expect(stranger.call("set_strength_exercises", { id: recorded, exercises: [] })).rejects.toThrow(/No activity/);
    await expect(stranger.call("undo_change", { changeId: logged.changeId })).rejects.toThrow(/No change/);
    expect((await stranger.call<any>("get_strength_progress")).exercises).toEqual([]);

    const readOnly = await t.connectAssistant(owner.api, ["data:read"]);
    await expect(readOnly.call("set_strength_exercises", { id: recorded, exercises: [] })).rejects.toThrow(/read-only/);
    expect((await readOnly.call<any>("get_strength_progress", { from: "2026-11-01", to: "2026-11-30" })).exercises.length).toBeGreaterThan(0);

    const noConsent = await t.createUser("lifter-noconsent@example.com", ["assistant_access"]);
    const refused = await t.connectAssistant(noConsent.api);
    await expect(refused.call("log_strength_workout", { startAt: "2026-11-20T17:00", durationS: 300, exercises: [{ name: "Row", sets: [{ reps: 8 }] }] })).rejects.toThrow(/Activities/);
    for (const connection of [assistant, stranger, readOnly, refused]) await connection.client.close();
  });

  it("offers the new tools with titles and the right safety hints", async () => {
    const { api } = await t.createUser("lifter-tools@example.com", [...ALL]);
    const { client } = await t.connectAssistant(api);
    const { tools } = await client.listTools();
    const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of ["get_best_efforts", "get_zone_distribution", "get_metric_trends", "get_strength_progress"]) expect(hints[name], name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(hints.log_strength_workout).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hints.set_strength_exercises).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    await client.close();
  });
});

describe("readiness", () => {
  it("combines resting heart rate, HRV and sleep against the user's own range, and appears in get_overview and check_in", async () => {
    const { api, userId } = await t.createUser("readiness@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);
    // No data yet: nothing to compare.
    expect((await call<any>("get_overview", {})).readiness).toMatchObject({ status: "not_enough_data" });

    const to = "2026-11-30";
    const day = (index: number) => addDays(to, -(34 - index));
    const garmin = await createIngestContext(t.db, userId, { provider: "garmin" });
    await writeBatch(garmin, {
      dailyValues: [
        // Resting heart rate 50/51, then 57 for the last three days; HRV 60/62, then 45.
        ...Array.from({ length: 35 }, (_, index) => ({ metric: "resting_heart_rate" as const, localDate: day(index), avg: index < 32 ? 50 + (index % 2) : 57 })),
        ...Array.from({ length: 35 }, (_, index) => ({ metric: "hrv_rmssd" as const, localDate: day(index), avg: index < 32 ? 60 + (index % 2) * 2 : 45 })),
      ],
      sleeps: Array.from({ length: 35 }, (_, index) => {
        const endAt = new Date(`${day(index)}T05:00:00Z`);
        return { externalId: `night-${index}`, startAt: new Date(endAt.getTime() - 8 * 3600_000), endAt, utcOffsetSeconds: 0, entryMethod: "device" as const, asleepS: 25_200 + (index % 2) * 600 };
      }),
    });

    const result = await call<any>("get_readiness", { from: "2026-11-26", to });
    expect(result.days).toHaveLength(5);
    expect(result.days[0]).toMatchObject({ date: "2026-11-26", status: "ready" });
    const last = result.days.at(-1);
    expect(last).toMatchObject({ date: to, status: "take_it_easy", signals: { hrv: { value: 45, status: "below_usual_range" }, restingHr: { value: 57, status: "above_usual_range" }, sleep: { status: "within_usual_range" } } });
    expect(last.reasons[0]).toMatch(/HRV is below and resting heart rate above/);
    // Defaults to today only.
    expect((await call<any>("get_readiness", {})).days).toHaveLength(1);
    await expect(call("get_readiness", { from: "2026-10-01", to })).rejects.toThrow(/at most 31 days/);
    expect((await call<any>("check_in", { peek: true })).readiness).toHaveProperty("status");
    await client.close();
  });
});

describe("how it felt", () => {
  it("records effort and feel per workout, scores unscored workouts from effort, and undoes exactly", async () => {
    const { api } = await t.createUser("felt@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);
    const today = (await call<any>("get_current_time", {})).localDate ?? (await call<any>("get_overview", {})).today;
    const logged = await call<any>("log_activity", { sport: "training", subSport: "cardio_training", startAt: `${today}T07:00`, durationS: 3600 });
    const id = logged.activity?.id ?? logged.id;
    expect((await call<any>("get_activity", { id })).trainingStress).toBeNull();
    // Nothing else can score it, so the effort does: an hour at 7 is 100.
    expect((await call<any>("check_in", { peek: true })).askUser[0]).toContain(`id ${id}`);
    const rated = await call<any>("update_activity", { id, effort: 7, feel: 4 });
    expect(rated.activity).toMatchObject({ effort: 7, feel: 4, trainingStress: 100, trainingStressMethod: "effort" });
    expect((await call<any>("get_training_load", { from: today, to: today })).days[0].trainingStress).toBe(100);
    expect((await call<any>("check_in", { peek: true })).askUser.join(" ")).not.toContain(id);
    await call("undo_change", { changeId: rated.changeId });
    expect(await call<any>("get_activity", { id })).toMatchObject({ effort: null, feel: null, trainingStress: null });
    await expect(call("update_activity", { id, effort: 11 })).rejects.toThrow();
    await client.close();
  });

  it("logs how the user feels as scores that readiness uses", async () => {
    const { api } = await t.createUser("feelings@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);
    expect((await call<any>("check_in", { peek: true })).askUser.at(-1)).toMatch(/No check-in from the user today/);
    await call("log_measurement", { metric: "soreness", value: 4 });
    await call("log_measurement", { metric: "illness_or_injury", value: 2 });
    await expect(call("log_measurement", { metric: "mood", value: 3.5 })).rejects.toThrow(/whole-number score/);
    await expect(call("log_measurement", { metric: "mood", value: 6 })).rejects.toThrow(/outside the plausible range/);
    const readiness = (await call<any>("get_readiness", {})).days[0];
    expect(readiness).toMatchObject({ status: "take_it_easy", reasons: [expect.stringMatching(/ill or injured/), "You reported being very sore."] });
    expect((await call<any>("check_in", { peek: true })).askUser.join(" ")).not.toMatch(/No check-in/);
    await client.close();
  });
});
