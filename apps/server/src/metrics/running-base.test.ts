import { describe, expect, it } from "vitest";
import { addDays } from "../ingest/time.js";
import { estimateRaceRange, vickersMarathon } from "./race.js";
import { type Run, criticalSpeed, runningBase, typicalSpeed } from "./running-base.js";

// A Wednesday, so the current week has begun.
const today = "2026-12-09";
const run = (offset: number, km: number, minutes: number): Run => ({ activityId: `run-${offset}-${km}`, date: addDays(today, offset), distanceM: km * 1000, durationS: minutes * 60 });

describe("running base", () => {
  it("sums weeks, averages the last four full weeks and finds the longest runs", () => {
    const runs: Run[] = [];
    // Four runs a week for twelve weeks: 8, 8, 10 km and a long run growing from 14 km.
    for (let week = 0; week < 12; week++) {
      const monday = -2 - 7 * (11 - week);
      runs.push(run(monday + 1, 8, 48), run(monday + 3, 8, 48), run(monday + 4, 10, 60), run(monday + 6, 14 + week, (14 + week) * 6.5));
    }
    const base = runningBase(runs.filter((entry) => entry.date <= today), today);
    expect(base.weeks).toHaveLength(12);
    expect(base.weeks.at(-1)!.weekStart).toBe("2026-12-07");
    expect(base.recent.runsPerWeek).toBe(4);
    // Full weeks 7–10 have long runs of 21–24 km (week 11 is the current, unfinished one).
    expect(base.recent.weeklyDistanceM).toBe(26_000 + 22_500);
    expect(base.longest30Days?.distanceM).toBe(24_000);
    expect(base.longest90Days?.distanceM).toBe(24_000);
    expect(base.typicalSpeedMps).toBeCloseTo(1000 / 360, 2);
  });

  it("has nothing to say about someone who has not run", () => {
    const base = runningBase([], today);
    expect(base.recent).toEqual({ weeklyDistanceM: 0, weeklyDurationS: 0, runsPerWeek: 0 });
    expect(base.longest30Days).toBeNull();
    expect(typicalSpeed([])).toBeNull();
  });
});

describe("critical speed", () => {
  it("fits distance against time over efforts of 2–20 minutes", () => {
    // A runner with CS 4 m/s and D′ 200 m.
    const efforts = [400, 1000, 1609.344, 5000, 10_000].map((distanceM) => ({ distanceM, timeS: (distanceM - 200) / 4 }));
    const cs = criticalSpeed(efforts);
    expect(cs?.speedMps).toBeCloseTo(4, 2);
    expect(cs?.dPrimeM).toBe(200);
    // 400 m takes 50 s and 10 km 41 min: both outside the window.
    expect(cs?.basedOn.map((effort) => effort.distanceM)).toEqual([1000, 1609.344, 5000]);
  });

  it("gives nothing for one effort or efforts that do not fit", () => {
    expect(criticalSpeed([{ distanceM: 5000, timeS: 1500 }])).toBeNull();
    // Slower over the shorter distance: not hard efforts.
    expect(criticalSpeed([{ distanceM: 1000, timeS: 400 }, { distanceM: 5000, timeS: 1100 }])).toBeNull();
  });
});

describe("race range", () => {
  it("follows the published Vickers–Vertosick example", () => {
    // A 10 km in 52:00 with 30 miles a week: about 4 h 15 min (docs/research/running-plans.md, section 7).
    expect(vickersMarathon({ distanceM: 10_000, timeS: 3120 }, 30 * 1609.344) / 60).toBeCloseTo(254.8, 0);
    const range = estimateRaceRange(42_195, [{ distanceM: 10_000, timeS: 3120, activityId: "a", date: "2026-11-20" }], 30 * 1609.344)!;
    expect(range.fastS / 60).toBeCloseTo(239.2, 0); // Riegel with 1.06
    expect(range.slowS / 60).toBeCloseTo(254.8, 0);
  });

  const efforts = [{ distanceM: 10_000, timeS: 3000, activityId: "a", date: "2026-11-20" }];
  it("widens the marathon range for low weekly volume", () => {
    const low = estimateRaceRange(42_195, efforts, 25_000)!;
    const high = estimateRaceRange(42_195, efforts, 70_000)!;
    expect(low.fastS).toBe(high.fastS);
    expect(low.slowS).toBeGreaterThan(high.slowS);
    expect(low.slowS / low.fastS).toBeGreaterThan(1.1);
  });

  it("keeps a narrow range close to the effort", () => {
    const range = estimateRaceRange(10_000, efforts, 40_000)!;
    expect(range.fastS).toBe(3000);
    expect(range.slowS / range.fastS).toBeLessThan(1.05);
  });
});
