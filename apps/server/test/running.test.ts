import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { mondayOf } from "../src/metrics/plan-targets.js";
import { buildFit } from "./fixtures.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ALL = ["activity", "health_metrics", "sleep", "body", "assistant_access"] as const;
const today = localDateInZone(new Date(), "UTC");
const day = (offset: number) => addDays(today, offset);
const nextMonday = addDays(mondayOf(today), 7);
const upload = (api: any, file: Buffer, name: string) => api(`/api/imports?filename=${name}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: file });
/** A run recorded by a watch, so it has streams and best efforts. */
const runOn = (offset: number, seconds: number, speed: number) => buildFit({ start: new Date(`${day(offset)}T00:30:00Z`), seconds, speed, sport: "running", subSport: "generic", heartRate: () => 150 });

async function assistant(email: string, scopes?: string[]) {
  const user = await t.createUser(email, [...ALL]);
  const connected = await t.connectAssistant(user.api, scopes);
  return { ...user, ...connected };
}

/** Four weeks of a 40 km runner: three 8 km runs and a 16 km long run a week, logged by hand. */
async function seedRunner(call: (name: string, args?: Record<string, unknown>) => Promise<any>) {
  for (let week = 0; week < 4; week++) {
    const sunday = day(-1 - 7 * week);
    for (const [offset, km] of [[0, 16], [-2, 8], [-4, 8], [-5, 8]] as const) {
      await call("log_activity", { sport: "running", startAt: `${addDays(sunday, offset)}T07:00`, durationS: km * 330, distanceM: km * 1000, trainingStress: km * 6 });
    }
  }
}

describe("running base", () => {
  it("is listed as a read tool and refuses without assistant access", async () => {
    const { client } = await assistant("running-tools@example.com");
    const { tools } = await client.listTools();
    for (const name of ["get_running_base", "check_planned_workouts"]) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool?.title).toBeTruthy();
      expect(tool?.outputSchema?.type).toBe("object");
    }
    const blocked = await t.createUser("running-blocked@example.com", ["activity"]);
    const { client: other } = await t.connectAssistant(blocked.api);
    const result = await other.callTool({ name: "get_running_base", arguments: {} });
    expect(result.isError).toBe(true);
  });

  it("returns weekly running, the longest recent run and a race range for running goals", async () => {
    const { api, call } = await assistant("running-base@example.com");
    expect((await call<any>("get_running_base")).note).toMatch(/No runs/);
    await seedRunner(call);
    // A hard 5 km and a hard 2 km from the watch give best efforts.
    expect((await upload(api, runOn(-10, 1300, 4.2), "tempo.fit")).status).toBeLessThan(300);
    expect((await upload(api, runOn(-12, 500, 4.3), "fast.fit")).status).toBeLessThan(300);
    await call("set_goal", { name: "Autumn Marathon", date: day(120), sport: "running", distanceM: 42_195, priority: "A" });

    const base = await call<any>("get_running_base");
    expect(base.weeks).toHaveLength(12);
    expect(base.recent.runsPerWeek).toBeGreaterThanOrEqual(4);
    expect(base.longest30Days).toMatchObject({ distanceM: 16_000 });
    expect(base.typicalSpeedMps).toBeGreaterThan(2.9);
    expect(base.bestEfforts.map((effort: any) => effort.distanceM)).toContain(5000);
    expect(base.criticalSpeed?.speedMps).toBeGreaterThan(3.5);
    const [goal] = base.goals;
    expect(goal).toMatchObject({ name: "Autumn Marathon", distanceM: 42_195 });
    expect(goal.estimatedRangeS.slow).toBeGreaterThan(goal.estimatedRangeS.fast);

    const listed = (await call<any>("list_goals")).goals[0];
    expect(listed.estimatedRangeS).toEqual(goal.estimatedRangeS);
    expect(listed.estimatedTimeS).toBe(goal.estimatedRangeS.fast);

    // No threshold pace is set: the 5 km best suggests one. Race equivalents come from the same efforts.
    expect(base.threshold).toMatchObject({ paceMps: null, perKm: null });
    expect(base.threshold.suggestion.paceMps).toBeGreaterThan(3.5);
    expect(base.threshold.suggestion.perKm).toMatch(/^\d:\d\d \/km$/);
    expect(base.raceEquivalents.map((race: any) => race.distanceM)).toEqual([5000, 10_000, 21_097.5, 42_195]);
    const marathon = base.raceEquivalents.at(-1);
    expect(marathon.timeS).toEqual(goal.estimatedRangeS);
    expect(marathon.perKm).toMatch(/^\d:\d\d–\d:\d\d \/km$/);
    expect(base.profile).toBeNull();
    expect(base).not.toHaveProperty("paces");

    // The generic outline decides nothing about running: no long runs or distances, and the caller sets its shape.
    const targets = await call<any>("generate_plan_targets", { taperWeeks: 0 });
    expect(targets.weeks.filter((week: any) => week.phase === "taper")).toEqual([]);
    expect(targets.weeks.some((week: any) => "longRunM" in week || "distanceM" in week)).toBe(false);
    expect(targets).not.toHaveProperty("longRun");

    // Long runs the assistant chooses are kept with the plan and shown beside the longest run done.
    const weeklyTargets = targets.weeks.map(({ weekStart, phase, load, hours }: any, i: number) => ({ weekStart, phase, load, hours, distanceM: 40_000 + i * 1000, longRunM: 16_000 + i * 500 }));
    const plan = await call<any>("save_plan", { name: "Marathon", startDate: targets.from, endDate: targets.to, weeklyTargets });
    const shown = await call<any>("get_plan", { id: plan.plan.id });
    expect(shown.weeks[0].target.longRunM).toBe(16_000);
    expect(shown.weeks[0]).toHaveProperty("longestRunM");
  });

  it("keeps the training profile the user gives, and uses a reported race time for estimates", async () => {
    const { call, client } = await assistant("running-profile@example.com");
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "set_training_profile");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false });
    await call("set_goal", { name: "City Half", date: day(90), sport: "running", distanceM: 21_097.5, priority: "A" });
    // No runs recorded: nothing to estimate from yet.
    expect((await call<any>("get_running_base")).raceEquivalents).toEqual([]);

    const saved = await call<any>("set_training_profile", { experience: "intermediate", injuryHistory: "occasional_or_past", currentRace: { distanceM: 10_000, timeS: 3000 }, runsPerWeek: 4, extras: ["strength"] });
    expect(saved.profile).toMatchObject({ experience: "intermediate", runsPerWeek: 4 });
    const base = await call<any>("get_running_base");
    expect(base.profile).toMatchObject({ experience: "intermediate", injuryHistory: "occasional_or_past", currentRace: { distanceM: 10_000, timeS: 3000 } });
    const tenK = base.raceEquivalents.find((race: any) => race.distanceM === 10_000);
    expect(tenK.timeS.fast).toBe(3000);
    expect(base.goals[0].estimateNote).toMatch(/reported/);
    expect((await call<any>("list_goals")).goals[0].estimatedRangeS).toEqual(base.goals[0].estimatedRangeS);

    // Only the fields given change; null clears one; the change can be undone.
    const next = await call<any>("set_training_profile", { runsPerWeek: 5, injuryHistory: null });
    expect(next.profile).toMatchObject({ experience: "intermediate", runsPerWeek: 5 });
    expect(next.profile).not.toHaveProperty("injuryHistory");
    await call("undo_change", { changeId: next.changeId });
    expect((await call<any>("get_running_base")).profile).toMatchObject({ runsPerWeek: 4, injuryHistory: "occasional_or_past" });
  });
});

describe("checking planned workouts", () => {
  it("gives a draft's numbers and research flags before it is written, and saves nothing", async () => {
    const { call } = await assistant("running-check@example.com");
    await seedRunner(call);
    const easy = (date: string, km: number) => ({ date, sport: "running", name: "Easy", distanceM: km * 1000, durationS: km * 330, load: km * 6 });
    const intervals = (date: string) => ({
      date,
      sport: "running",
      name: "Intervals 5 × 1 km",
      blocks: [
        { name: "Warm up", steps: [{ intensity: "warmup", endType: "time", endValue: 900 }] },
        { name: "Main set", repeat: 5, steps: [{ endType: "time", endValue: 240, targets: [{ metric: "pace", unit: "percent_threshold", low: 103, high: 108 }] }, { intensity: "recovery", endType: "time", endValue: 120 }] },
        { name: "Cool down", steps: [{ intensity: "cooldown", endType: "time", endValue: 600 }] },
      ],
    });
    const draft = [intervals(nextMonday), intervals(addDays(nextMonday, 1)), easy(addDays(nextMonday, 3), 8), easy(addDays(nextMonday, 6), 24)];

    const check = await call<any>("check_planned_workouts", { workouts: draft });
    expect(check.from).toBe(nextMonday);
    // Only the long run is flagged: hard days in a row are the assistant's call, and shown in the numbers.
    expect(check.flags.map((flag: any) => flag.code)).toEqual(["long_run_jump"]);
    // 24 km after a longest of 16 km: 50 % longer.
    expect(check.flags[0]).toMatchObject({ level: "warn", date: addDays(nextMonday, 6), source: "frandsen2025" });
    expect(check.flags[0].message).toMatch(/5,205 runners/);
    expect(check.weeks[0]).toMatchObject({ weekStart: nextMonday, workouts: 4, runs: 4, hardSessions: 2, longestRunM: 24_000, longestBeforeM: 16_000 });
    expect(check.weeks[0].runDistanceChange).toBeTypeOf("number");
    expect(check.weeks[0].fitnessEnd).toBeTypeOf("number");
    expect(check.summary).not.toMatch(/fix/i);
    expect((await call<any>("list_planned_workouts", { from: nextMonday, to: addDays(nextMonday, 6) })).workouts).toEqual([]);

    // A long run within 10 % of the recent longest is not flagged.
    const better = [intervals(nextMonday), easy(addDays(nextMonday, 2), 8), easy(addDays(nextMonday, 4), 8), easy(addDays(nextMonday, 6), 17)];
    const fine = await call<any>("check_planned_workouts", { workouts: better });
    expect(fine.flags).toEqual([]);

    // Writing the careless week returns the same concerns; checking by dates finds them too.
    const written = await call<any>("plan_workouts", { workouts: draft });
    expect(written.guardrails.map((flag: any) => flag.code)).toContain("long_run_jump");
    const saved = await call<any>("check_planned_workouts", { from: nextMonday, to: addDays(nextMonday, 6) });
    expect(saved.flags.map((flag: any) => flag.code)).toEqual(["long_run_jump"]);
    // Replacing the drafted days clears the long run; Tuesday's intervals were not replaced and still count.
    const replaced = await call<any>("check_planned_workouts", { workouts: better, replaceDays: true });
    expect(replaced.flags).toEqual([]);
    expect(replaced.weeks[0]).toMatchObject({ hardSessions: 2 });
  });

  it("works out run distance from planned time when none is given", async () => {
    const { call } = await assistant("running-estimate@example.com");
    await seedRunner(call);
    const check = await call<any>("check_planned_workouts", { workouts: [{ date: addDays(nextMonday, 6), sport: "running", name: "Long run", durationS: 3 * 3600, load: 180 }] });
    expect(check.distanceNote).toBeTruthy();
    expect(check.flags.map((flag: any) => flag.code)).toContain("long_run_jump");
  });

  it("refuses ranges in the past", async () => {
    const { client } = await assistant("running-past@example.com");
    const result = await client.callTool({ name: "check_planned_workouts", arguments: { from: day(-20), to: day(-10) } });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toMatch(/get_plan_compliance/);
  });

  it("shows running distance against the plan's weekly targets", async () => {
    const { call } = await assistant("running-targets@example.com");
    await seedRunner(call);
    const monday = mondayOf(today);
    const plan = await call<any>("save_plan", { name: "Base", startDate: monday, endDate: addDays(monday, 13), weeklyTargets: [{ weekStart: monday, phase: "build", load: 250, hours: 4, distanceM: 40_000 }] });
    const week = (await call<any>("get_plan", { id: plan.plan.id })).weeks.find((candidate: any) => candidate.weekStart === monday);
    expect(week.target).toMatchObject({ distanceM: 40_000 });
    expect(week.ranDistanceM).toBeTypeOf("number");
  });
});
