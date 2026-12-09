import { describe, expect, it } from "vitest";
import { addDays } from "../ingest/time.js";
import type { Run } from "../metrics/running-base.js";
import { type CheckedWorkout, type GuardrailInput, checkPlan, hardSeconds, isHard } from "./guardrails.js";

/**
 * Scenario checks: four runner profiles, each with a sensible and a careless
 * 16-week marathon plan. The sensible plans must raise no strong flag; the
 * careless ones must raise the long-run jump and the missing taper. Other
 * choices (hard days in a row, lighter weeks) are the assistant's and only
 * show in the weekly numbers.
 */
const today = "2026-12-07"; // A Monday.
const raceDate = addDays(today, 7 * 16 - 1); // Sunday of week 16.

interface Profile {
  name: string;
  /** Weekly distance now, km; longest run of the last month, km; runs a week. */
  weeklyKm: number;
  longestKm: number;
  runsPerWeek: number;
  /** Weeks since the last run, for a comeback. */
  breakWeeks?: number;
}

const PROFILES: Profile[] = [
  { name: "novice", weeklyKm: 15, longestKm: 8, runsPerWeek: 3 },
  { name: "40 km a week", weeklyKm: 40, longestKm: 16, runsPerWeek: 4 },
  { name: "70 km a week", weeklyKm: 70, longestKm: 28, runsPerWeek: 6 },
  { name: "comeback", weeklyKm: 0, longestKm: 0, runsPerWeek: 0, breakWeeks: 8 },
];

const PACE_S_PER_KM = 360;

function history(profile: Profile): Run[] {
  const runs: Run[] = [];
  if (profile.runsPerWeek === 0) return runs;
  for (let week = 1; week <= 6; week++) {
    const sunday = addDays(today, -7 * (week - 1) - 1);
    const others = profile.runsPerWeek - 1;
    const easy = (profile.weeklyKm - profile.longestKm) / others;
    runs.push({ activityId: `h${week}l`, date: sunday, distanceM: profile.longestKm * 1000, durationS: profile.longestKm * PACE_S_PER_KM });
    for (let i = 0; i < others; i++) runs.push({ activityId: `h${week}e${i}`, date: addDays(sunday, -2 * (i + 1)), distanceM: easy * 1000, durationS: easy * PACE_S_PER_KM });
  }
  return runs;
}

function workout(date: string, name: string, km: number, hardMinutes = 0): CheckedWorkout {
  const durationS = km * PACE_S_PER_KM;
  // Easy running at about 65 load an hour, hard minutes at about 100.
  const load = Math.round((durationS - hardMinutes * 60) / 3600 * 65 + (hardMinutes / 60) * 100);
  const hardS = hardMinutes * 60;
  return { date, name, sport: "running", distanceM: km * 1000, distanceEstimated: false, durationS, load, hardS, hard: isHard({ hardS, durationS, load }) };
}

/** A plan that follows the guardrails: long run up by at most ~8 % a week from the recent longest, a lighter fourth week, one quality session, a two-week taper. */
function goodPlan(profile: Profile): CheckedWorkout[] {
  const plan: CheckedWorkout[] = [];
  let longest = Math.max(profile.longestKm, 5);
  let easy = Math.max(profile.weeklyKm - profile.longestKm, 9) / Math.max(profile.runsPerWeek - 1, 2);
  const peakLong = 32;
  const longs: number[] = [];
  for (let week = 0; week < 16; week++) {
    const monday = addDays(today, 7 * week);
    const taper = week === 14 ? 0.6 : week === 15 ? 0.4 : null;
    const recovery = (week + 1) % 4 === 0 && taper === null;
    if (!recovery && taper === null && week > 0) {
      longest = Math.min(longest * 1.08, peakLong);
      easy = Math.min(easy * 1.05, 14);
    }
    const factor = taper ?? (recovery ? 0.7 : 1);
    const long = Math.round(longest * factor * 10) / 10;
    longs.push(long);
    if (week === 15) {
      plan.push(workout(addDays(monday, 1), "Easy with strides", 6, 2), workout(addDays(monday, 3), "Easy", 5), workout(raceDate, "Race", 42.195, 200));
      continue;
    }
    plan.push(workout(addDays(monday, 1), "Threshold 3 × 10 min", Math.round(easy * factor * 10) / 10, 30));
    plan.push(workout(addDays(monday, 3), "Easy", Math.round(easy * factor * 10) / 10));
    if (profile.runsPerWeek >= 4) plan.push(workout(addDays(monday, 4), "Easy", Math.round(easy * factor * 10) / 10));
    plan.push(workout(addDays(monday, 6), "Long run", long));
  }
  return plan;
}

/** A careless plan: the long run jumps straight up, two hard days in a row every week, no lighter weeks and no taper. */
function badPlan(profile: Profile): CheckedWorkout[] {
  const plan: CheckedWorkout[] = [];
  for (let week = 0; week < 16; week++) {
    const monday = addDays(today, 7 * week);
    const long = Math.min(Math.max(profile.longestKm, 8) * 1.5 + week, 34);
    plan.push(workout(addDays(monday, 1), "Intervals 6 × 1 km", 10, 24), workout(addDays(monday, 2), "Tempo 30 min", 10, 30), workout(addDays(monday, 4), "Easy", 10));
    if (week === 15) plan.push(workout(raceDate, "Race", 42.195, 200));
    else plan.push(workout(addDays(monday, 6), "Long run", long));
  }
  return plan;
}

function input(profile: Profile, workouts: CheckedWorkout[]): GuardrailInput {
  const ctl = (profile.weeklyKm * PACE_S_PER_KM * 65) / 3600 / 7;
  return {
    today,
    workouts,
    history: history(profile),
    availability: null,
    races: [{ date: raceDate, name: "City Marathon", priority: "A", sport: "running" }],
    start: { date: today, ctl, atl: ctl },
    doneStress: new Map(),
  };
}

describe("guardrails on 16-week marathon plans", () => {
  for (const profile of PROFILES) {
    it(`finds no strong concern in a sensible plan (${profile.name})`, () => {
      const result = checkPlan(input(profile, goodPlan(profile)));
      expect(result.flags.filter((flag) => flag.level === "strong").map((flag) => flag.message)).toEqual([]);
      expect(result.flags.map((flag) => flag.code)).not.toContain("taper_missing");
      expect(result.weeks).toHaveLength(16);
    });

    it(`flags a careless plan (${profile.name})`, () => {
      const codes = checkPlan(input(profile, badPlan(profile))).flags.map((flag) => flag.code);
      expect(codes).toContain("long_run_jump");
      expect(codes).toContain("taper_missing");
      expect(new Set(codes)).toEqual(new Set(["long_run_jump", "taper_missing"]));
    });
  }

  it("does not compare the race itself with earlier long runs", () => {
    const flags = checkPlan(input(PROFILES[1]!, goodPlan(PROFILES[1]!))).flags;
    expect(flags.some((flag) => flag.date === raceDate && flag.code === "long_run_jump")).toBe(false);
  });

  it("orders strong flags first and gives each a source", () => {
    // A first long run more than twice the recent longest is a strong concern.
    const plan = [workout(addDays(today, 6), "Long run", 34), ...badPlan(PROFILES[1]!).slice(4)];
    const flags = checkPlan(input(PROFILES[1]!, plan)).flags;
    expect(flags[0]).toMatchObject({ level: "strong", code: "long_run_jump", source: "frandsen2025" });
    const rank = { strong: 0, warn: 1, note: 2 } as const;
    for (let i = 1; i < flags.length; i++) expect(rank[flags[i]!.level]).toBeGreaterThanOrEqual(rank[flags[i - 1]!.level]);
    expect(flags.every((flag) => flag.source.length > 0)).toBe(true);
  });

  it("sums weeks with running distance, hard sessions, easy share, longest runs and fitness", () => {
    const weeks = checkPlan(input(PROFILES[1]!, badPlan(PROFILES[1]!))).weeks;
    const week = weeks[0]!;
    expect(week).toMatchObject({ weekStart: today, workouts: 4, runs: 4, hardSessions: 2, longestRunM: 24_000, longestBeforeM: 16_000 });
    expect(week.runDistanceM).toBe(30_000 + 24_000);
    expect(week.easyShare).toBeGreaterThan(0.6);
    // 54 km against the 40 km of the week before.
    expect(week.runDistanceChange).toBeCloseTo(0.35, 2);
    // The second week's longest (25 km) is compared with the first week's 24 km.
    expect(weeks[1]).toMatchObject({ longestRunM: 25_000, longestBeforeM: 24_000 });
    expect(weeks[0]!.fitnessChange).toBeGreaterThan(0);
    expect(weeks[1]!.fitnessEnd).toBeGreaterThan(weeks[0]!.fitnessEnd);
  });

  it("leaves the taper of 5 and 10 km races to the assistant", () => {
    const plan = badPlan(PROFILES[1]!);
    const tenK = { ...input(PROFILES[1]!, plan), races: [{ date: raceDate, name: "City 10K", priority: "A" as const, sport: "running", distanceM: 10_000 }] };
    expect(checkPlan(tenK).flags.map((flag) => flag.code)).not.toContain("taper_missing");
  });
});

describe("hard sessions", () => {
  it("counts time at or above threshold-like effort in steps", () => {
    const blocks = [
      { steps: [{ intensity: "warmup" as const, endType: "time" as const, endValue: 600 }] },
      { repeat: 4, steps: [{ endType: "time" as const, endValue: 300, targets: [{ metric: "pace" as const, unit: "percent_threshold" as const, low: 98, high: 104 }] }, { intensity: "recovery" as const, endType: "time" as const, endValue: 120 }] },
    ];
    expect(hardSeconds(blocks, {})).toBe(1200);
    const easy = [{ steps: [{ endType: "time" as const, endValue: 3600, targets: [{ metric: "heart_rate" as const, unit: "zone" as const, low: 2 }] }] }];
    expect(hardSeconds(easy, {})).toBe(0);
    // Marathon pace is moderate, not hard.
    const marathonPace = [{ steps: [{ endType: "time" as const, endValue: 3600, targets: [{ metric: "pace" as const, unit: "percent_threshold" as const, low: 88, high: 92 }] }] }];
    expect(hardSeconds(marathonPace, {})).toBe(0);
  });

  it("falls back to average intensity without steps", () => {
    expect(isHard({ hardS: null, durationS: 3600, load: 85 })).toBe(true);
    expect(isHard({ hardS: null, durationS: 3600, load: 60 })).toBe(false);
    expect(isHard({ hardS: null, durationS: 3600, load: null })).toBe(false);
  });
});
