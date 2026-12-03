import { describe, expect, it } from "vitest";
import { computeLoadSeries, rampRate } from "./load.js";
import {
  type Thresholds, channelStats, elevationChange, hrZoneBounds, normalizedPower, powerZoneBounds, recordedSeconds, trainingStress, heartRateStress, loadShare, effortStress,
  workKj, zoneSeconds,
} from "./workout.js";

const seq = (n: number, value: (i: number) => number) => Float64Array.from({ length: n }, (_, i) => value(i));
const none: Thresholds = { ftpW: null, thresholdHrBpm: null, maxHrBpm: null, restingHrBpm: null, hrZoneBoundsBpm: null, powerZoneBoundsW: null };

describe("normalizedPower", () => {
  it("equals the power for a steady effort", () => {
    expect(normalizedPower(seq(3600, (i) => i), seq(3600, () => 200))).toBeCloseTo(200, 6);
  });

  it("is above the average for a variable effort", () => {
    // Alternating 5 minutes at 100 W and 5 minutes at 300 W: average 200 W.
    const power = seq(3600, (i) => (Math.floor(i / 300) % 2 === 0 ? 100 : 300));
    const np = normalizedPower(seq(3600, (i) => i), power)!;
    // Without smoothing the value would be ((100^4 + 300^4) / 2)^(1/4) ≈ 253 W.
    expect(np).toBeGreaterThan(245);
    expect(np).toBeLessThan(253);
  });

  it("counts a pause as stopped time, not as riding", () => {
    // 10 minutes at 200 W, a 30-minute stop, 10 more minutes at 200 W.
    const elapsed = seq(1200, (i) => (i < 600 ? i : i + 1800));
    expect(normalizedPower(elapsed, seq(1200, () => 200))).toBeCloseTo(200, 0);
    expect(recordedSeconds(elapsed)).toBe(1199);
  });

  it("is null for under five minutes of data", () => {
    expect(normalizedPower(seq(200, (i) => i), seq(200, () => 250))).toBeNull();
    expect(normalizedPower(seq(200, (i) => i), undefined)).toBeNull();
  });
});

describe("stream statistics", () => {
  it("ignores missing readings and weights by time", () => {
    const elapsed = Float64Array.from([0, 1, 2, 3]);
    expect(channelStats(elapsed, Float64Array.from([100, NaN, 200, 150]))).toEqual({ avg: 150, max: 200 });
    expect(channelStats(elapsed, Float64Array.from([NaN, NaN, NaN, NaN]))).toEqual({ avg: null, max: null });
    expect(channelStats(elapsed, Float64Array.from([0, 90, 0, 90]), { skipZero: true }).avg).toBe(90);
  });

  it("sums climbing while ignoring sub-metre noise", () => {
    expect(elevationChange(Float64Array.from([100, 100.4, 99.8, 100.3, 105, 104.6, 110, 100]))).toEqual({ gainM: 10, lossM: 10 });
    expect(elevationChange(undefined)).toBeNull();
  });

  it("computes work in kilojoules", () => {
    expect(workKj(seq(3600, (i) => i), seq(3600, () => 200))).toBeCloseTo(720, 5);
  });

  it("splits time into zones", () => {
    const elapsed = seq(100, (i) => i);
    const hr = seq(100, (i) => (i < 40 ? 100 : i < 90 ? 150 : 180));
    expect(zoneSeconds(elapsed, hr, [120, 160])).toEqual([40, 50, 10]);
    expect(zoneSeconds(elapsed, hr, null)).toBeNull();
  });
});

describe("zones and training stress", () => {
  it("derives default zones from thresholds", () => {
    expect(powerZoneBounds({ ...none, ftpW: 250 })).toEqual([138, 188, 225, 263, 300, 375]);
    expect(hrZoneBounds({ ...none, thresholdHrBpm: 170 })).toEqual([138, 151, 158, 168]);
    expect(hrZoneBounds({ ...none, maxHrBpm: 190 })).toEqual([139, 152, 159, 169]);
    expect(hrZoneBounds({ ...none, thresholdHrBpm: 170, hrZoneBoundsBpm: [120, 140] })).toEqual([120, 140]);
    expect(hrZoneBounds(none)).toBeNull();
  });

  it("scores one hour at FTP as 100", () => {
    const stress = trainingStress({ durationS: 3600, normalizedPowerW: 250, avgHrBpm: 160, thresholds: { ...none, ftpW: 250, thresholdHrBpm: 170 } });
    expect(stress).toEqual({ trainingStress: 100, intensityFactor: 1, method: "power" });
  });

  it("falls back to heart rate when there is no power", () => {
    const stress = trainingStress({ durationS: 7200, normalizedPowerW: null, avgHrBpm: 140, thresholds: { ...none, thresholdHrBpm: 170, restingHrBpm: 50 } })!;
    expect(stress.method).toBe("heart_rate");
    expect(stress.intensityFactor).toBeCloseTo(0.75, 5);
    expect(stress.trainingStress).toBeCloseTo(112.5, 5);
  });

  it("gives nothing without thresholds", () => {
    expect(trainingStress({ durationS: 3600, normalizedPowerW: 250, avgHrBpm: 150, thresholds: none })).toBeNull();
  });
});

describe("computeLoadSeries", () => {
  it("fills rest days, and reports form from the previous day's fitness and fatigue", () => {
    const series = computeLoadSeries(new Map([["2026-06-01", 100], ["2026-06-03", 50]]), "2026-06-04");
    expect(series.map((day) => day.localDate)).toEqual(["2026-06-01", "2026-06-02", "2026-06-03", "2026-06-04"]);
    expect(series[0]).toMatchObject({ trainingStress: 100, tsb: 0 });
    expect(series[0]!.ctl).toBeCloseTo(100 / 42, 6);
    expect(series[0]!.atl).toBeCloseTo(100 / 7, 6);
    expect(series[1]!.trainingStress).toBe(0);
    expect(series[1]!.tsb).toBeCloseTo(100 / 42 - 100 / 7, 6);
    expect(series[1]!.atl).toBeLessThan(series[0]!.atl);
  });

  it("converges to the daily stress when it is constant", () => {
    const days = new Map<string, number>();
    for (let i = 0; i < 400; i++) days.set(new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), 60);
    const last = computeLoadSeries(days, "2026-02-04").at(-1)!;
    expect(last.ctl).toBeCloseTo(60, 1);
    expect(last.atl).toBeCloseTo(60, 3);
  });

  it("is empty without workouts", () => {
    expect(computeLoadSeries(new Map(), "2026-06-04")).toEqual([]);
  });
});

describe("heart-rate and pace load", () => {
  const hr = { ...none, thresholdHrBpm: 170, maxHrBpm: 190, restingHrBpm: 50 };
  const steady = (bpm: number, seconds: number) => {
    const elapsed = Float64Array.from({ length: seconds }, (_, i) => i);
    return { elapsed, heartRate: new Float64Array(seconds).fill(bpm) };
  };

  it("scores one hour at threshold heart rate as 100", () => {
    const { elapsed, heartRate } = steady(170, 3600);
    expect(heartRateStress(elapsed, heartRate, hr)).toBeCloseTo(100, 0);
  });

  it("weights time above threshold more than time below it", () => {
    const easy = steady(130, 3600);
    const hard = steady(180, 3600);
    expect(heartRateStress(easy.elapsed, easy.heartRate, hr)!).toBeLessThan(50);
    expect(heartRateStress(hard.elapsed, hard.heartRate, hr)!).toBeGreaterThan(120);
  });

  it("needs resting and maximum heart rate, and a minute of readings", () => {
    const { elapsed, heartRate } = steady(150, 3600);
    expect(heartRateStress(elapsed, heartRate, { ...hr, restingHrBpm: null })).toBeNull();
    expect(heartRateStress(elapsed, heartRate, { ...hr, maxHrBpm: null })).toBeNull();
    const short = steady(150, 30);
    expect(heartRateStress(short.elapsed, short.heartRate, hr)).toBeNull();
  });

  it("uses the heart-rate stream before the average, and power before both", () => {
    const { elapsed, heartRate } = steady(170, 3600);
    const fromStream = trainingStress({ durationS: 3600, normalizedPowerW: null, avgHrBpm: 140, thresholds: hr, elapsed, heartRate })!;
    expect(fromStream.method).toBe("heart_rate");
    expect(fromStream.trainingStress).toBeCloseTo(100, 0);
    expect(fromStream.intensityFactor).toBeCloseTo(1, 1);
    const withPower = trainingStress({ durationS: 3600, normalizedPowerW: 200, avgHrBpm: 140, thresholds: { ...hr, ftpW: 250 }, elapsed, heartRate })!;
    expect(withPower.method).toBe("power");
  });

  it("scores runs from pace when there is no heart rate", () => {
    const stress = trainingStress({ durationS: 3600, normalizedPowerW: null, avgHrBpm: null, thresholds: { ...none, thresholdPaceMps: 4 }, sport: "running", avgSpeedMps: 3.6 })!;
    expect(stress.method).toBe("pace");
    expect(stress.trainingStress).toBeCloseTo(81, 5);
    expect(trainingStress({ durationS: 3600, normalizedPowerW: null, avgHrBpm: null, thresholds: { ...none, thresholdPaceMps: 4 }, sport: "cycling", avgSpeedMps: 8 })).toBeNull();
  });
});

describe("load shares and ramp", () => {
  it("counts strength as fatigue only and mobility as neither", () => {
    expect(loadShare("training", "strength_training")).toEqual({ fitness: 0, fatigue: 1 });
    expect(loadShare("training", "yoga")).toEqual({ fitness: 0, fatigue: 0 });
    expect(loadShare("meditation", "generic")).toEqual({ fitness: 0, fatigue: 0 });
    expect(loadShare("running", "trail")).toEqual({ fitness: 1, fatigue: 1 });
  });

  it("keeps the day's total while fitness and fatigue use their shares", () => {
    const series = computeLoadSeries(new Map([["2026-06-01", { total: 100, fitness: 0, fatigue: 100 }]]), "2026-06-02");
    expect(series[0]).toMatchObject({ trainingStress: 100, ctl: 0 });
    expect(series[0]!.atl).toBeGreaterThan(0);
  });

  it("reads the weekly change in fitness", () => {
    const week = (from: number, to: number) =>
      Array.from({ length: 8 }, (_, i) => ({ localDate: `2026-06-0${i + 1}`, ctl: from + ((to - from) * i) / 7 }));
    expect(rampRate(week(30, 30.5))).toEqual({ perWeek: 0.5, status: "steady" });
    expect(rampRate(week(30, 34))).toEqual({ perWeek: 4, status: "building" });
    expect(rampRate(week(30, 38))).toEqual({ perWeek: 8, status: "too_fast" });
    expect(rampRate(week(30, 26))).toEqual({ perWeek: -4, status: "easing" });
    expect(rampRate(week(30, 34).slice(2))).toEqual({ perWeek: null, status: "not_enough_data" });
  });
});

describe("effort-based load", () => {
  it("counts an hour at effort 7 as 100 and needs an effort", () => {
    expect(effortStress(3600, 7)).toEqual({ trainingStress: 100, intensityFactor: 1, method: "effort" });
    expect(effortStress(1800, 3.5)!.trainingStress).toBeCloseTo(12.5, 5);
    expect(effortStress(3600, null)).toBeNull();
    expect(effortStress(null, 5)).toBeNull();
  });
});
