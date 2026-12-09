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

    // Weekly targets for a running goal come with running distance.
    const targets = await call<any>("generate_plan_targets", {});
    expect(targets.weeks[0].distanceM).toBeGreaterThan(20_000);
    expect(targets.notes.join(" ")).toMatch(/km a week/);
  });
});

describe("checking planned workouts", () => {
  it("flags a draft before it is written and saves nothing", async () => {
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
    const codes = check.flags.map((flag: any) => flag.code);
    expect(codes).toContain("long_run_jump");
    expect(codes).toContain("hard_days_back_to_back");
    // 24 km after a longest of 16 km: 50 % longer.
    expect(check.flags.find((flag: any) => flag.code === "long_run_jump")).toMatchObject({ level: "warn", date: addDays(nextMonday, 6), source: "frandsen2025" });
    expect(check.weeks[0]).toMatchObject({ weekStart: nextMonday, workouts: 4, runs: 4, hardSessions: 2 });
    expect((await call<any>("list_planned_workouts", { from: nextMonday, to: addDays(nextMonday, 6) })).workouts).toEqual([]);

    // A sensible week has no strong concern.
    const better = [intervals(nextMonday), easy(addDays(nextMonday, 2), 8), easy(addDays(nextMonday, 4), 8), easy(addDays(nextMonday, 6), 17)];
    const fine = await call<any>("check_planned_workouts", { workouts: better });
    expect(fine.flags.filter((flag: any) => flag.level !== "note")).toEqual([]);

    // Writing the careless week returns the same concerns; checking by dates finds them too.
    const written = await call<any>("plan_workouts", { workouts: draft });
    expect(written.guardrails.map((flag: any) => flag.code)).toContain("long_run_jump");
    const saved = await call<any>("check_planned_workouts", { from: nextMonday, to: addDays(nextMonday, 6) });
    expect(saved.flags.map((flag: any) => flag.code)).toEqual(expect.arrayContaining(["long_run_jump", "hard_days_back_to_back"]));
    // Replacing the drafted days clears the long run; Tuesday's intervals were not replaced and still follow Monday's.
    const replaced = await call<any>("check_planned_workouts", { workouts: better, replaceDays: true });
    const codes2 = replaced.flags.map((flag: any) => flag.code);
    expect(codes2).toContain("hard_days_back_to_back");
    expect(codes2).not.toContain("long_run_jump");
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
