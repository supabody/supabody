import { describe, expect, it } from "vitest";
import { addDays } from "../ingest/time.js";
import { bestTimes, computeCurves, paceCurve, powerCurve, powerPerSecond } from "./curves.js";
import { epleyOneRepMax, summariseSets } from "./strength.js";
import { trendOn, trendSeries } from "./trends.js";

const seq = (n: number, value: (i: number) => number) => Float64Array.from({ length: n }, (_, i) => value(i));

describe("power curve", () => {
  it("equals the power for a steady effort and leaves out durations longer than the workout", () => {
    const curve = powerCurve(seq(3600, (i) => i), seq(3600, () => 200));
    expect(curve).toEqual({ 5: 200, 15: 200, 30: 200, 60: 200, 120: 200, 300: 200, 600: 200, 1200: 200, 1800: 200, 3600: 200 });
  });

  it("finds the hardest stretch of each length", () => {
    // 20 minutes at 150 W with one minute at 400 W in the middle.
    const power = seq(1200, (i) => (i >= 600 && i < 660 ? 400 : 150));
    const curve = powerCurve(seq(1200, (i) => i), power);
    expect(curve["60"]).toBe(400);
    expect(curve["30"]).toBe(400);
    expect(curve["120"]).toBe(275);
    expect(curve["1200"]).toBe(162.5);
  });

  it("does not join two efforts across a pause into a longer one", () => {
    // 10 minutes at 300 W, the timer stopped for 30 minutes, 10 more minutes at 300 W.
    const elapsed = seq(1200, (i) => (i < 600 ? i : i + 1800));
    const curve = powerCurve(elapsed, seq(1200, () => 300));
    expect(curve["600"]).toBeCloseTo(300, 0);
    // No 20 minutes at 300 W ever happened: the best 20-minute window holds at most one of the two blocks.
    expect(curve["1200"]).toBeLessThanOrEqual(150.5);
    expect(curve["1800"]).toBeLessThanOrEqual(100.5);
    // The whole recording, pause included, spans 50 minutes of clock time.
    expect(curve["3600"]).toBeUndefined();
  });

  it("shortens a pause longer than the longest window instead of filling it second by second", () => {
    const elapsed = Float64Array.from([0, 1, 2, 500_000, 500_001]);
    const perSecond = powerPerSecond(elapsed, Float64Array.from([100, 100, 100, 100, 100]), 7200);
    expect(perSecond!.length).toBe(2 + 7200 + 2);
  });

  it("skips a recording whose samples lie hours apart instead of filling memory with it", () => {
    // 100 000 samples two hours apart: second by second that would be 720 million values (several gigabytes).
    const elapsed = seq(100_000, (i) => i * 7200);
    const power = seq(100_000, () => 200);
    const before = process.memoryUsage().arrayBuffers;
    const started = performance.now();
    expect(powerPerSecond(elapsed, power, 7200)).toBeNull();
    expect(powerCurve(elapsed, power)).toEqual({});
    expect(computeCurves({ elapsed_s: elapsed, power, heart_rate: power }, "cycling")).toEqual({ powerW: {}, paceS: {}, hrBpm: {} });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(50 * 1024 * 1024);
  });

  it("resamples up to the limit, never beyond it, and survives a broken clock", () => {
    const elapsed = seq(10, (i) => i * 7200);
    const power = seq(10, () => 200);
    // Nine pauses of two hours and the last sample's one second.
    expect(powerPerSecond(elapsed, power, 7200)!.length).toBe(9 * 7200 + 1);
    expect(powerPerSecond(elapsed, power, 7200, 9 * 7200 + 1)).not.toBeNull();
    expect(powerPerSecond(elapsed, power, 7200, 9 * 7200)).toBeNull();
    expect(powerCurve(Float64Array.from([0, 1, Infinity, NaN, 5, 6]), seq(6, () => 200))).toEqual({});
    expect(powerCurve(Float64Array.from([0, -1e12, 5, 6, 7, 8, 9, 10]), seq(8, () => 200))).toEqual({});
  });

  it("counts missing readings as zero, ignores sensor spikes and holds a value between sparse samples", () => {
    const elapsed = seq(61, (i) => i * 5);
    const power = seq(61, (i) => (i === 10 ? 9000 : i === 20 ? NaN : 200));
    const curve = powerCurve(elapsed, power);
    expect(curve["5"]).toBe(200);
    expect(curve["300"]).toBeCloseTo((290 * 200) / 300, 0);
    expect(Math.max(...Object.values(curve))).toBe(200);
  });

  it("is empty without power", () => {
    expect(powerCurve(seq(100, (i) => i), undefined)).toEqual({});
    expect(powerCurve(seq(100, (i) => i), seq(100, () => NaN))).toEqual({});
  });
});

describe("pace curve", () => {
  it("gives the time for each distance at a steady pace and leaves out distances not covered", () => {
    // 4 m/s for 50 minutes: 12 km.
    const streams = { elapsed_s: seq(3001, (i) => i), distance: seq(3001, (i) => i * 4) };
    expect(paceCurve(streams, "running")).toEqual({ 400: 100, 1000: 250, 1609.344: 402.3, 5000: 1250, 10000: 2500 });
  });

  it("finds the fastest stretch", () => {
    // 1 km at 3 m/s, then 1 km at 5 m/s, then 1 km at 3 m/s.
    const distance: number[] = [0];
    const elapsed: number[] = [0];
    for (const speed of [3, 5, 3]) {
      const from = distance.at(-1)!;
      const start = elapsed.at(-1)!;
      for (let t = 1; from + speed * t <= from + 1000.001; t++) {
        distance.push(from + speed * t);
        elapsed.push(start + t);
      }
    }
    const curve = paceCurve({ elapsed_s: Float64Array.from(elapsed), distance: Float64Array.from(distance) }, "running");
    expect(curve["1000"]).toBeCloseTo(200, 0);
    expect(curve["400"]).toBeCloseTo(80, 0);
  });

  it("counts a pause as time standing still", () => {
    // 500 m in 100 s, the timer stopped for 10 minutes, another 500 m in 100 s.
    const elapsed = seq(202, (i) => (i <= 100 ? i : i - 1 + 600));
    const distance = seq(202, (i) => (i <= 100 ? i * 5 : (i - 1) * 5));
    const curve = paceCurve({ elapsed_s: elapsed, distance }, "running");
    expect(curve["400"]).toBe(80);
    // The kilometre includes the stop: 800 s, not a made-up 200 s.
    expect(curve["1000"]).toBe(800);
  });

  it("ignores a position jump no runner could make", () => {
    const distance = seq(601, (i) => i * 3 + (i >= 300 ? 2000 : 0));
    const curve = paceCurve({ elapsed_s: seq(601, (i) => i), distance }, "running");
    // The second of the jump adds no distance at all, so the kilometre takes one second longer than 333.3 s.
    expect(curve["1000"]).toBeCloseTo(1000 / 3 + 1, 0);
    expect(curve["5000"]).toBeUndefined();
  });

  it("uses speed when there is no distance stream, and is empty with neither", () => {
    const elapsed = seq(501, (i) => i);
    expect(paceCurve({ elapsed_s: elapsed, speed: seq(501, () => 4) }, "running")).toEqual({ 400: 100, 1000: 250, 1609.344: 402.3 });
    expect(paceCurve({ elapsed_s: elapsed }, "running")).toEqual({});
    expect(bestTimes({ t: [], d: [] }, [400])).toEqual({});
  });

  it("computes both curves for a workout", () => {
    const curves = computeCurves({ elapsed_s: seq(601, (i) => i), power: seq(601, () => 250), distance: seq(601, (i) => i * 8) }, "cycling");
    expect(curves.powerW["600"]).toBe(250);
    expect(curves.paceS["1000"]).toBe(125);
  });
});

describe("metric trends", () => {
  const days = (count: number, last: string, value: (index: number) => number | null) => {
    const map = new Map<string, number>();
    for (let i = 0; i < count; i++) {
      const v = value(i);
      if (v !== null) map.set(addDays(last, -(count - 1 - i)), v);
    }
    return map;
  };

  it("reports a steady metric as within its usual range", () => {
    const trend = trendOn(days(35, "2026-11-30", (i) => 50 + (i % 2)), "2026-11-30");
    expect(trend.status).toBe("within_usual_range");
    expect(trend.recentCount).toBe(7);
    expect(trend.baselineCount).toBe(28);
    expect(trend.baselineAvg).toBeCloseTo(50.5, 5);
    expect(trend.usualLow!).toBeLessThan(50.5);
    expect(trend.usualHigh!).toBeGreaterThan(50.5);
  });

  it("sees a recent rise or fall against the earlier baseline, which the recent days do not move", () => {
    const risen = trendOn(days(35, "2026-11-30", (i) => (i < 28 ? 50 + (i % 2) : 58)), "2026-11-30");
    expect(risen).toMatchObject({ status: "above_usual_range", recentAvg: 58 });
    expect(risen.baselineAvg).toBeCloseTo(50.5, 5);
    expect(risen.delta).toBeCloseTo(7.5, 5);
    expect(risen.deltaPct).toBeCloseTo((7.5 / 50.5) * 100, 5);
    const fallen = trendOn(days(35, "2026-11-30", (i) => (i < 28 ? 60 + (i % 3) : 45)), "2026-11-30");
    expect(fallen.status).toBe("below_usual_range");
  });

  it("skips days without a value instead of counting them as zero", () => {
    // A reading every other day.
    const trend = trendOn(days(35, "2026-11-30", (i) => (i % 2 === 0 ? 70 : null)), "2026-11-30");
    expect(trend.recentAvg).toBe(70);
    expect(trend.baselineAvg).toBe(70);
    expect(trend.recentCount).toBe(4);
    expect(trend.baselineCount).toBe(14);
    expect(trend.status).toBe("within_usual_range");
  });

  it("gives no status without enough days, and no baseline from too few", () => {
    expect(trendOn(new Map(), "2026-11-30")).toMatchObject({ status: "not_enough_data", recentAvg: null, baselineAvg: null, usualLow: null, delta: null });
    const sparse = trendOn(days(35, "2026-11-30", (i) => (i % 7 === 6 ? 72 : null)), "2026-11-30");
    expect(sparse).toMatchObject({ status: "not_enough_data", recentAvg: 72, recentCount: 1, baselineAvg: null, baselineCount: 4 });
    const fewRecent = trendOn(days(35, "2026-11-30", (i) => (i < 28 || i === 34 ? 50 + (i % 2) : null)), "2026-11-30");
    expect(fewRecent.status).toBe("not_enough_data");
    expect(fewRecent.delta).not.toBeNull();
  });

  it("can use a 60-day baseline", () => {
    const trend = trendOn(days(67, "2026-11-30", (i) => (i < 30 ? 40 : 50)), "2026-11-30", { recentDays: 7, baselineDays: 60, minRecent: 3, minBaseline: 10 });
    expect(trend.baselineCount).toBe(60);
    expect(trend.baselineAvg).toBe(45);
  });

  it("builds one row per day for charts, with gaps left as gaps", () => {
    const values = days(40, "2026-11-30", (i) => (i === 38 ? null : 50 + (i % 2)));
    const series = trendSeries(values, "2026-11-27", "2026-11-30");
    expect(series.map((day) => day.date)).toEqual(["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"]);
    expect(series[2]).toMatchObject({ value: null });
    expect(series[2]!.recentAvg).not.toBeNull();
    expect(series[3]!.usualLow!).toBeLessThan(series[3]!.usualHigh!);
    expect(trendSeries(new Map([["2026-11-30", 5]]), "2026-11-30", "2026-11-30")).toEqual([{ date: "2026-11-30", value: 5, recentAvg: null, usualLow: null, usualHigh: null }]);
  });
});

describe("strength arithmetic", () => {
  const set = (weightKg: number | null, reps: number | null, more: Partial<Parameters<typeof summariseSets>[0][number]> = {}) => ({ setType: "normal" as const, loadType: "external" as const, weightKg, reps, durationS: null, ...more });

  it("estimates a one-repetition maximum with the Epley formula", () => {
    expect(epleyOneRepMax(100, 1)).toBe(100);
    expect(epleyOneRepMax(100, 5)).toBeCloseTo(116.67, 2);
    expect(epleyOneRepMax(80, 10)).toBeCloseTo(106.67, 2);
    expect(epleyOneRepMax(60, 20)).toBeNull();
    expect(epleyOneRepMax(0, 5)).toBeNull();
  });

  it("summarises work sets and leaves warm-ups out", () => {
    const summary = summariseSets([set(40, 10, { setType: "warm_up" }), set(80, 8), set(85, 5), set(80, 8, { setType: "failure" })]);
    expect(summary).toEqual({ workSets: 3, totalReps: 21, bestSet: { weightKg: 80, reps: 8 }, estimatedOneRepMaxKg: 101.3, volumeKg: 1705, maxReps: 8, longestSetS: null });
  });

  it("does not invent loads for bodyweight or timed sets", () => {
    const pullUps = summariseSets([set(null, 10, { loadType: "bodyweight" }), set(10, 6, { loadType: "weighted_bodyweight" })]);
    expect(pullUps).toMatchObject({ workSets: 2, totalReps: 16, maxReps: 10, bestSet: null, estimatedOneRepMaxKg: null, volumeKg: null });
    const plank = summariseSets([set(null, null, { loadType: "bodyweight", durationS: 60 }), set(null, null, { loadType: "bodyweight", durationS: 90 })]);
    expect(plank).toMatchObject({ totalReps: null, maxReps: null, longestSetS: 90, volumeKg: null });
    expect(summariseSets([])).toMatchObject({ workSets: 0, bestSet: null, volumeKg: null });
    // Too many repetitions for an estimate: the heaviest set is still the best set.
    expect(summariseSets([set(30, 20), set(35, 15)])).toMatchObject({ bestSet: { weightKg: 35, reps: 15 }, estimatedOneRepMaxKg: null, volumeKg: 1125 });
  });
});
