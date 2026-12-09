import { describe, expect, it } from "vitest";
import { addDays } from "../ingest/time.js";
import { type WeekPhase, longRunTargets, mondayOf, planTargets, runningTargetDefaults, runningTargets } from "./plan-targets.js";
import { estimateRaceTime } from "./race.js";

describe("plan targets", () => {
  const monday = "2026-12-07";

  it("builds, adds a lighter week every fourth week and tapers into the event", () => {
    const race = addDays(monday, 12 * 7 - 1); // a Sunday, twelve weeks on
    const result = planTargets({ from: monday, to: race, event: true, ctl: 30, atl: 30, weeklyHours: null });
    expect(result.weeks).toHaveLength(12);
    expect(result.weeks.map((week) => week.phase)).toEqual(["build", "build", "build", "recovery", "build", "build", "build", "recovery", "build", "taper", "taper", "race"]);
    expect(result.weeks[0]).toMatchObject({ weekStart: monday, load: 210, hours: 3.5 });
    // Each build week grows a little; a recovery week is clearly lighter; building resumes from where it was.
    expect(result.weeks[1]!.load).toBeGreaterThan(result.weeks[0]!.load);
    expect(result.weeks[3]!.load).toBeLessThan(result.weeks[2]!.load * 0.7);
    expect(result.weeks[4]!.load).toBeGreaterThan(result.weeks[2]!.load);
    expect(result.weeks.at(-1)!.load).toBeLessThan(result.weeks.at(-2)!.load);
    expect(result.peakWeeklyLoad).toBe(result.weeks[8]!.load);
    // Fitter and fresh on race day.
    expect(result.projected.fitness).toBeGreaterThan(30);
    expect(result.projected.form).toBeGreaterThan(0);
  });

  it("keeps within the hours available and says so", () => {
    const result = planTargets({ from: monday, to: addDays(monday, 8 * 7 - 1), event: false, ctl: 40, atl: 40, weeklyHours: 4 });
    expect(Math.max(...result.weeks.map((week) => week.load))).toBeLessThanOrEqual(240);
    expect(result.weeks.every((week) => week.phase === "build" || week.phase === "recovery")).toBe(true);
    expect(result.notes.join(" ")).toMatch(/more than the 4 hours/);
  });

  it("starts a beginner at a couple of easy hours, and handles a short run-up to an event", () => {
    const beginner = planTargets({ from: monday, to: addDays(monday, 27), event: false, ctl: 0, atl: 0, weeklyHours: null });
    expect(beginner.weeks[0]!.load).toBe(120);
    const short = planTargets({ from: monday, to: addDays(monday, 13), event: true, ctl: 50, atl: 60, weeklyHours: null });
    expect(short.weeks.map((week) => week.phase)).toEqual(["build", "race"]);
    expect(short.notes[0]).toMatch(/too short/);
  });

  it("starts with the week containing the first day", () => {
    expect(mondayOf("2026-12-03")).toBe("2026-11-30");
    expect(planTargets({ from: "2026-12-03", to: "2026-12-20", event: false, ctl: 20, atl: 20, weeklyHours: null }).weeks[0]!.weekStart).toBe("2026-11-30");
  });
});

describe("race estimate", () => {
  const effort = (distanceM: number, timeS: number) => ({ distanceM, timeS, activityId: "a", date: "2026-11-20" });

  it("uses Riegel from the closest distance", () => {
    const estimate = estimateRaceTime(21_097.5, [effort(5000, 1500), effort(10_000, 3100), effort(400, 80)]);
    expect(estimate?.basedOn.distanceM).toBe(10_000);
    // 3100 × 2.10975^1.06 ≈ 6840 s
    expect(estimate?.timeS).toBe(6840);
  });

  it("gives nothing without a usable effort", () => {
    expect(estimateRaceTime(42_195, [effort(400, 80)])).toBeNull();
    expect(estimateRaceTime(42_195, [effort(1000, 240)])).toBeNull();
    expect(estimateRaceTime(42_195, [])).toBeNull();
  });
});

describe("long runs towards a running race", () => {
  const phases = (list: string) => list.split(" ").map((phase) => ({ phase: phase as WeekPhase }));

  it("grows at most 10 % past the longest of the four weeks before, eases in recovery weeks and stops for race week", () => {
    const weeks = phases("build build build recovery build build build recovery build build build recovery build taper taper race");
    const plan = longRunTargets(weeks, { longest30DaysM: 16_000, raceDistanceM: 42_195 })!;
    const history = [16_000, ...plan.longRunsM.map((long) => long ?? 0)];
    plan.longRunsM.forEach((long, i) => {
      if (long !== null) expect(long).toBeLessThanOrEqual(Math.max(...history.slice(Math.max(0, i - 3), i + 1)) * 1.1);
    });
    expect(plan.peakM).toBe(32_000);
    expect(plan.longRunsM[3]).toBeLessThan(plan.longRunsM[2]!);
    expect(plan.longRunsM.at(-1)).toBeNull();
    // The taper cuts the long run, the last taper week more.
    expect(plan.longRunsM[13]).toBeLessThan(32_000);
    expect(plan.longRunsM[14]).toBeLessThan(plan.longRunsM[13]!);
  });

  it("does not take bigger steps when the race is near, and says what that means", () => {
    const plan = longRunTargets(phases("build build build build taper taper race"), { longest30DaysM: 16_000, raceDistanceM: 42_195 })!;
    expect(plan.peakM).toBeLessThan(25_000);
    expect(plan.notes[0]).toMatch(/short of the 25–35 km.*13 minutes slower.*later race/);
  });

  it("keeps a runner who already runs long at what the race needs, and gives nothing without a recent run", () => {
    const plan = longRunTargets(phases("build build race"), { longest30DaysM: 20_000, raceDistanceM: 10_000 })!;
    expect(plan.longRunsM.slice(0, 2)).toEqual([15_000, 15_000]);
    expect(plan.notes[0]).toMatch(/already beyond/);
    expect(longRunTargets(phases("build race"), { longest30DaysM: null, raceDistanceM: 5000 })).toBeNull();
    expect(longRunTargets(phases("build race"), { longest30DaysM: 10_000, raceDistanceM: 100_000 })).toBeNull();
  });

  it("tapers a 10 km in race week alone and limits how far weekly running grows", () => {
    const race = addDays("2026-12-07", 10 * 7 - 1);
    const targets = planTargets({ from: "2026-12-07", to: race, event: true, ctl: 30, atl: 30, weeklyHours: null, ...runningTargetDefaults(10_000) });
    expect(targets.weeks.filter((week) => week.phase === "taper")).toHaveLength(0);
    expect(targets.weeks.at(-1)!.phase).toBe("race");
    expect(targets.peakWeeklyLoad).toBeLessThanOrEqual(targets.startingWeeklyLoad * 1.5 + 5);
    const running = runningTargets(targets, { recentWeeklyM: 25_000, longest30DaysM: 8_000, raceDistanceM: 10_000 });
    // Race week holds the race and a little easy running.
    expect(running.weeks.at(-1)!.distanceM).toBeGreaterThan(10_000);
    expect(running.weeks.at(-1)!.distanceM).toBeLessThan(running.weeks.at(-2)!.distanceM!);
  });
});
