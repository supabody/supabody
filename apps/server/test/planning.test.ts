import { Decoder, Stream } from "@garmin/fitsdk";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assistantCheckIns, auditLog, goals, plannedWorkoutPushes, plannedWorkouts, trainingAvailability, trainingPlans, workoutPushSettings, workoutTemplateBlocks, workoutTemplateSteps, workoutTemplates } from "../src/db/schema/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { markMissedPlanned } from "../src/planning/match.js";
import { buildFit } from "./fixtures.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- tool and API results are checked field by field */

/** Stand-in for the providers' servers, as in providers.test.ts. */
type Reply = Response | ((url: URL, init: RequestInit) => Response | Promise<Response>);
let routes: Record<string, Reply> = {};
const calls: Array<{ key: string; headers: Record<string, string>; body: string }> = [];
const providerHttp: typeof fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const key = `${init.method ?? "GET"} ${url.host}${url.pathname}`;
  calls.push({ key, headers: Object.fromEntries(new Headers(init.headers).entries()), body: init.body ? String(init.body) : "" });
  const match = Object.keys(routes).sort((a, b) => b.length - a.length).find((route) => key.startsWith(route));
  if (!match) return new Response("no such route in test", { status: 500 });
  const reply = routes[match]!;
  if (typeof reply === "function") return reply(url, init);
  return new Response(reply.status === 204 ? null : await reply.clone().arrayBuffer(), { status: reply.status, headers: reply.headers });
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const count = (prefix: string) => calls.filter((call) => call.key.startsWith(prefix)).length;

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp({ INTERVALS_CLIENT_ID: "icu-app", INTERVALS_CLIENT_SECRET: "icu-secret" }, { providerHttp });
});
afterAll(() => t.stop());

const ALL = ["activity", "health_metrics", "sleep", "body", "assistant_access"] as const;
const today = localDateInZone(new Date(), "UTC");
const day = (offset: number) => addDays(today, offset);
// Early in the UTC day with the fixture's +2 h offset, so the local date is the UTC date.
const rideOn = (offset: number, seconds = 1800, time = "00:30:00") => buildFit({ start: new Date(`${day(offset)}T${time}Z`), seconds, power: () => 200, heartRate: () => 140 });
const upload = (api: any, file: Buffer, name: string) => api(`/api/imports?filename=${name}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: file });

const MAIN_SET = [
  { name: "Warm up", steps: [{ intensity: "warmup", endType: "time", endValue: 600, targets: [{ metric: "power", unit: "percent_threshold", low: 50, high: 65 }] }] },
  { name: "Main set", repeat: 3, steps: [{ name: "Hard", endType: "time", endValue: 300, targets: [{ metric: "power", unit: "percent_threshold", low: 100, high: 110 }] }, { name: "Easy", intensity: "recovery", endType: "time", endValue: 300, targets: [{ metric: "power", unit: "percent_threshold", low: 50 }] }] },
];

async function assistant(email: string, scopes?: string[]) {
  const user = await t.createUser(email, [...ALL]);
  const connected = await t.connectAssistant(user.api, scopes);
  return { ...user, ...connected };
}

describe("goals, plans and templates", () => {
  it("lists the planning tools with safety annotations", async () => {
    const { client } = await assistant("plan-tools@example.com");
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "set_goal", "list_goals", "delete_goal", "save_plan", "list_plans", "get_plan", "delete_plan", "save_workout_template", "list_workout_templates", "delete_workout_template",
        "plan_workouts", "update_planned_workout", "delete_planned_workouts", "list_planned_workouts", "get_planned_workout", "get_plan_compliance", "get_projected_load", "push_planned_workouts", "check_in", "set_availability", "generate_plan_targets",
      ]),
    );
    expect(tools.find((tool) => tool.name === "check_in")!.annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.find((tool) => tool.name === "plan_workouts")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    await client.close();
  });

  it("sets, changes, lists and deletes goals, each undoable, and shows them in the overview", async () => {
    const { call, client } = await assistant("goals@example.com");
    await expect(call("set_goal", { kind: "event", name: "No date" })).rejects.toThrow(/needs a date/);
    const race = await call<any>("set_goal", { name: "City Marathon", date: day(120), sport: "running", distanceM: 42195, priority: "A", targetTimeS: 12600 });
    expect(race.goal).toMatchObject({ kind: "event", name: "City Marathon", daysAway: 120, priority: "A", status: "active" });
    const open = await call<any>("set_goal", { name: "Ride 200 km a week" });
    expect(open.goal).toMatchObject({ kind: "open", date: null, daysAway: null });
    await call("set_goal", { name: "Old 10k", date: day(-30), sport: "running" });

    const listed = await call<any>("list_goals");
    expect(listed.goals.map((goal: any) => goal.name)).toEqual(["City Marathon", "Ride 200 km a week"]);
    expect((await call<any>("list_goals", { includePast: true })).goals).toHaveLength(3);

    const changed = await call<any>("set_goal", { id: race.goal.id, targetTimeS: 12000 });
    expect(changed.goal).toMatchObject({ name: "City Marathon", targetTimeS: 12000 });
    await call("undo_change", { changeId: changed.changeId });
    expect((await call<any>("list_goals")).goals[0].targetTimeS).toBe(12600);

    const overview = await call<any>("get_overview");
    expect(overview.upcomingGoals).toMatchObject([{ name: "City Marathon", daysAway: 120, priority: "A" }]);
    expect(overview.plannedToday).toBeUndefined();

    const removed = await call<any>("delete_goal", { id: race.goal.id });
    expect((await call<any>("list_goals")).goals.map((goal: any) => goal.name)).toEqual(["Ride 200 km a week"]);
    await call("undo_change", { changeId: removed.changeId });
    expect((await call<any>("list_goals")).goals[0]).toMatchObject({ id: race.goal.id, name: "City Marathon" });
    await call("undo_change", { changeId: open.changeId });
    expect((await call<any>("list_goals")).goals).toHaveLength(1);
    await client.close();
  });

  it("saves templates with steps, estimates their totals, and reuses them", async () => {
    const { call, client } = await assistant("templates@example.com");
    await call("set_athlete_settings", { effectiveFrom: day(-60), ftpW: 250 });
    const saved = await call<any>("save_workout_template", { name: "VO2 3 x 5", sport: "cycling", environment: "indoor", blocks: MAIN_SET });
    expect(saved.template).toMatchObject({ name: "VO2 3 x 5", stepCount: 3 });
    expect(saved.template.estimated.durationS).toBe(600 + 3 * 600);
    expect(saved.template.estimated.load).toBeGreaterThan(30);
    await expect(call("save_workout_template", { name: "Bad", sport: "cycling", blocks: [{ steps: [{ endType: "time" }] }] })).rejects.toThrow();

    const one = await call<any>("list_workout_templates", { id: saved.template.id });
    expect(one.templates[0].blocks[1]).toMatchObject({ name: "Main set", repeat: 3 });
    expect(one.templates[0].blocks[1].steps[0].targets).toEqual([{ metric: "power", unit: "percent_threshold", low: 100, high: 110 }]);

    const replaced = await call<any>("save_workout_template", { id: saved.template.id, name: "VO2 4 x 5", sport: "cycling", blocks: [{ ...MAIN_SET[1], repeat: 4 }], estimatedLoad: 55 });
    expect(replaced.template).toMatchObject({ name: "VO2 4 x 5", estimated: { durationS: 2400, load: 55 } });
    await call("undo_change", { changeId: replaced.changeId });
    expect((await call<any>("list_workout_templates")).templates).toMatchObject([{ name: "VO2 3 x 5", environment: "indoor", stepCount: 3 }]);

    const planned = await call<any>("plan_workouts", { workouts: [{ date: day(2), templateId: saved.template.id }] });
    expect(planned.created[0]).toMatchObject({ name: "VO2 3 x 5", sport: "cycling", planned: { durationS: 2400 } });
    await expect(call("delete_workout_template", { id: saved.template.id })).rejects.toThrow(/1 upcoming planned workout/);
    await expect(call("undo_change", { changeId: saved.changeId })).rejects.toThrow(/use this template/);
    await call("delete_planned_workouts", { ids: [planned.created[0].id] });
    const gone = await call<any>("delete_workout_template", { id: saved.template.id });
    expect((await call<any>("list_workout_templates")).templates).toEqual([]);
    await call("undo_change", { changeId: gone.changeId });
    expect((await call<any>("list_workout_templates", { id: saved.template.id })).templates[0].blocks).toHaveLength(2);
    await client.close();
  });

  it("needs the user's consent to store activity data", async () => {
    const user = await t.createUser("plan-noconsent@example.com", ["assistant_access"]);
    const { call, client } = await t.connectAssistant(user.api);
    await expect(call("set_goal", { name: "Race", date: day(30) })).rejects.toThrow(/has not allowed Supabody to store "Activities"/);
    await expect(call("plan_workouts", { workouts: [{ date: day(1), sport: "running", name: "Easy" }] })).rejects.toThrow(/Activities/);
    await client.close();
  });
});

describe("undo never reaches another user's rows", () => {
  it("leaves a goal, plan, template or workout untouched when a change record names someone else's id", async () => {
    const victim = await assistant("undo-victim@example.com");
    const attacker = await assistant("undo-attacker@example.com");
    const goal = (await victim.call<any>("set_goal", { name: "Victim race", date: day(60), sport: "running" })).goal;
    const plan = (await victim.call<any>("save_plan", { name: "Victim plan", goalId: goal.id, startDate: day(0), endDate: day(60) })).plan;
    const template = (await victim.call<any>("save_workout_template", { name: "Victim intervals", sport: "cycling", blocks: MAIN_SET })).template;
    await upload(victim.api, rideOn(-1), "victim.fit");
    const ride = (await victim.call<any>("list_activities", {})).activities[0];
    await victim.call("set_strength_exercises", { id: ride.id, exercises: [{ name: "Squat", sets: [{ reps: 5, weightKg: 100 }] }] });
    const stepsBefore = (await t.db.select().from(workoutTemplateBlocks).where(eq(workoutTemplateBlocks.templateId, template.id))).length;

    // Change records are written by the server; these stand for one that went wrong.
    const forge = async (entityType: string, entityId: string, before: unknown) => {
      const [row] = await t.db.insert(auditLog).values({ userId: attacker.userId, actor: "test", tool: "test", entityType, entityId, action: "delete", before }).returning({ id: auditLog.id });
      return row!.id;
    };
    const stamp = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const changes = [
      await forge("goal", goal.id, { id: goal.id, userId: attacker.userId, kind: "open", name: "Taken", status: "active", ...stamp }),
      await forge("training_plan", plan.id, { plan: { id: plan.id, userId: attacker.userId, name: "Taken", startDate: day(0), endDate: day(1), status: "active", ...stamp } }),
      await forge("workout_template", template.id, { row: { id: template.id, userId: attacker.userId, name: "Taken", sport: "running", subSport: "generic", inLibrary: true, ...stamp }, blocks: [] }),
      await forge("strength", ride.id, { exercises: [], editedFields: [] }),
    ];
    for (const changeId of changes) await attacker.call("undo_change", { changeId }).catch(() => undefined);

    expect(await t.db.select({ userId: goals.userId, name: goals.name }).from(goals).where(eq(goals.id, goal.id))).toEqual([{ userId: victim.userId, name: "Victim race" }]);
    expect(await t.db.select({ userId: trainingPlans.userId, name: trainingPlans.name }).from(trainingPlans).where(eq(trainingPlans.id, plan.id))).toEqual([{ userId: victim.userId, name: "Victim plan" }]);
    expect(await t.db.select({ userId: workoutTemplates.userId, name: workoutTemplates.name }).from(workoutTemplates).where(eq(workoutTemplates.id, template.id))).toEqual([{ userId: victim.userId, name: "Victim intervals" }]);
    expect((await t.db.select().from(workoutTemplateBlocks).where(eq(workoutTemplateBlocks.templateId, template.id))).length).toBe(stepsBefore);
    expect((await victim.call<any>("get_activity", { id: ride.id })).strength).toMatchObject([{ name: "Squat" }]);
    expect((await attacker.call<any>("list_goals", { includePast: true })).goals).toEqual([]);
    expect((await victim.call<any>("get_plan", { id: plan.id })).goal).toMatchObject({ id: goal.id });
  });
});

describe("planned workouts", () => {
  it("writes a whole week in one call, lists it, and returns the steps of one", async () => {
    const { call, client } = await assistant("week@example.com");
    const plan = await call<any>("save_plan", { name: "Base block", startDate: day(0), endDate: day(27), notes: "Three key sessions a week." });
    await expect(call("save_plan", { name: "Backwards", startDate: day(5), endDate: day(1) })).rejects.toThrow(/is after endDate/);
    await expect(call("plan_workouts", { workouts: [{ date: day(1), name: "No sport" }] })).rejects.toThrow(/sport is required/);

    const week = await call<any>("plan_workouts", {
      planId: plan.plan.id,
      workouts: [
        { date: day(1), sport: "cycling", name: "Intervals", blocks: MAIN_SET, environment: "indoor" },
        { date: day(2), sport: "running", name: "Easy run", description: "45 minutes by feel", durationS: 2700, load: 35 },
        { date: day(3), timeOfDay: "06:30", sport: "swimming", name: "Swim", description: "Technique", durationS: 2400 },
        { date: day(3), timeOfDay: "18:00", sport: "training", subSport: "strength_training", name: "Gym", blocks: [{ repeat: 3, steps: [{ endType: "reps", endValue: 5, strength: { exercise: "Back squat", weightKg: 80 } }] }] },
      ],
    });
    expect(week.created).toHaveLength(4);
    expect(week.push).toEqual({ sendingTo: [], notSendingTo: [] });

    const listed = await call<any>("list_planned_workouts");
    expect(listed.workouts.map((workout: any) => [workout.date, workout.name, workout.status, workout.structured])).toEqual([
      [day(1), "Intervals", "planned", true], [day(2), "Easy run", "planned", false], [day(3), "Swim", "planned", false], [day(3), "Gym", "planned", true],
    ]);
    expect(listed.workouts[1]).toMatchObject({ planned: { durationS: 2700, load: 35, distanceM: null }, completed: null, compliance: null, description: "45 minutes by feel" });
    // Inline steps are a one-off, not a library template.
    expect(listed.workouts[0].templateId).toBeNull();
    expect((await call<any>("list_workout_templates")).templates).toEqual([]);

    const detail = await call<any>("get_planned_workout", { id: week.created[0].id });
    expect(detail).toMatchObject({ name: "Intervals", environment: "indoor", planned: { durationS: 2400 } });
    expect(detail.blocks[1].steps).toHaveLength(2);
    const gym = await call<any>("get_planned_workout", { id: week.created[3].id });
    expect(gym.blocks[0].steps[0]).toMatchObject({ endType: "reps", endValue: 5, strength: { exercise: "Back squat", weightKg: 80 } });

    expect((await call<any>("list_plans")).plans).toMatchObject([{ name: "Base block", workouts: { planned: 4, completed: 0 } }]);
    const current = await call<any>("get_plan");
    expect(current.plan).toMatchObject({ name: "Base block", notes: "Three key sessions a week." });
    expect(current.totals).toMatchObject({ planned: 4, upcoming: 4, completedPct: null });

    // Undoing the batch removes all four and their one-off templates.
    await call("undo_change", { changeId: week.changeId });
    expect((await call<any>("list_planned_workouts")).workouts).toEqual([]);
    expect(await t.db.select().from(workoutTemplates)).toEqual(expect.not.arrayContaining([expect.objectContaining({ name: "Intervals" })]));
    await client.close();
  });

  it("matches a completed workout to the plan, reports compliance, and unmatches when it is deleted", async () => {
    const { api, call, client } = await assistant("match@example.com");
    const planned = await call<any>("plan_workouts", {
      allowProtectedDays: true,
      workouts: [
        { date: day(-1), sport: "cycling", name: "Endurance ride", durationS: 3600, load: 50 },
        { date: day(-1), sport: "running", name: "Run off the bike", durationS: 1200 },
      ],
    });
    // Yesterday has passed with nothing done: both are missed.
    expect((await call<any>("list_planned_workouts", { from: day(-1), to: day(-1) })).workouts.map((workout: any) => workout.status)).toEqual(["missed", "missed"]);

    expect((await upload(api, rideOn(-1, 3000), "ride.fit")).status).toBeLessThan(300);
    const after = (await call<any>("list_planned_workouts", { from: day(-1), to: day(-1) })).workouts;
    expect(after[0]).toMatchObject({ name: "Endurance ride", status: "completed", completed: { durationS: 3000, matchedBy: "auto" }, compliance: { durationPct: 83 } });
    expect(after[1]).toMatchObject({ name: "Run off the bike", status: "missed", completed: null });
    const activityId = after[0].completed.activityId;

    const report = await call<any>("get_plan_compliance", { from: day(-7), to: today });
    expect(report.totals).toMatchObject({ planned: 2, completed: 1, missed: 1, completedPct: 50, durationPct: 63 });
    expect(report.notDone).toMatchObject([{ name: "Run off the bike", status: "missed" }]);
    expect(report.weeks.reduce((sum: number, week: any) => sum + week.completed, 0)).toBe(1);

    // A completed planned workout is protected from changes and from deletion.
    await expect(call("update_planned_workout", { id: planned.created[0].id, date: day(3) })).rejects.toThrow(/matched to a completed activity/);
    await expect(call("delete_planned_workouts", { ids: [planned.created[0].id] })).rejects.toThrow(/every matching planned workout is completed/);
    const partial = await call<any>("delete_planned_workouts", { from: day(-1), to: day(-1) });
    expect(partial).toMatchObject({ deleted: 1, keptCompleted: [{ name: "Endurance ride" }] });
    await call("undo_change", { changeId: partial.changeId });

    const deleted = await call<any>("delete_activity", { id: activityId });
    expect((await call<any>("get_planned_workout", { id: planned.created[0].id })).status).toBe("missed");
    await call("undo_change", { changeId: deleted.changeId });
    expect((await call<any>("get_planned_workout", { id: planned.created[0].id }))).toMatchObject({ status: "completed", completed: { activityId } });

    // Re-labelled as a run, it no longer fits the ride and fits the planned run instead.
    await call("update_activity", { id: activityId, sport: "running" });
    const relabelled = (await call<any>("list_planned_workouts", { from: day(-1), to: day(-1) })).workouts;
    expect(relabelled.map((workout: any) => workout.status)).toEqual(["missed", "completed"]);

    // The assistant can overrule matching by hand, and hand it back.
    await call("update_planned_workout", { id: planned.created[0].id, completedActivityId: activityId });
    const manual = (await call<any>("list_planned_workouts", { from: day(-1), to: day(-1) })).workouts;
    expect(manual[0]).toMatchObject({ status: "completed", completed: { matchedBy: "manual" } });
    expect(manual[1].status).toBe("missed");
    await call("update_planned_workout", { id: planned.created[0].id, completedActivityId: null });
    expect((await call<any>("list_planned_workouts", { from: day(-1), to: day(-1) })).workouts.map((workout: any) => workout.status)).toEqual(["missed", "completed"]);
    await client.close();
  });

  it("matches a workout done a day late, and the job marks unmatched past days as missed", async () => {
    const { api, userId, call, client } = await assistant("moved@example.com");
    const planned = await call<any>("plan_workouts", { allowProtectedDays: true, workouts: [{ date: day(-3), sport: "cycling", name: "Long ride", durationS: 2400 }] });
    await upload(api, rideOn(-2, 2000), "late.fit");
    expect(await call<any>("get_planned_workout", { id: planned.created[0].id })).toMatchObject({ status: "completed", completed: { date: day(-2) } });

    // A planned workout whose day passed while nothing happened: only the job notices.
    const [stale] = await t.db.insert(plannedWorkouts).values({ userId, name: "Forgotten", sport: "running", scheduledDate: day(-5) }).returning();
    await t.db.insert(plannedWorkouts).values({ userId, name: "Still ahead", sport: "running", scheduledDate: day(1) });
    expect(await markMissedPlanned(t.db)).toBeGreaterThanOrEqual(1);
    const rows = await t.db.select().from(plannedWorkouts).where(eq(plannedWorkouts.userId, userId));
    expect(rows.find((row) => row.id === stale!.id)!.status).toBe("missed");
    expect(rows.find((row) => row.name === "Still ahead")!.status).toBe("planned");
    await client.close();
  });

  it("matches a workout to today's plan as it arrives and mentions today's plan in the overview", async () => {
    const { api, call, client } = await assistant("today@example.com");
    await call("plan_workouts", { workouts: [{ date: today, sport: "cycling", name: "Morning spin", durationS: 1800 }] });
    expect((await call<any>("get_overview")).plannedToday).toMatchObject([{ name: "Morning spin", status: "planned" }]);
    await upload(api, rideOn(0, 1800), "spin.fit");
    expect((await call<any>("get_overview")).plannedToday).toMatchObject([{ name: "Morning spin", status: "completed" }]);
    await client.close();
  });

  it("protects past and completed days when a week is rewritten", async () => {
    const { api, call, client } = await assistant("guard@example.com");
    await expect(call("plan_workouts", { workouts: [{ date: day(-2), sport: "running", name: "Backdated" }] })).rejects.toThrow(/every date is protected.*in the past/);
    const first = await call<any>("plan_workouts", {
      workouts: [
        { date: today, sport: "cycling", name: "Done ride", durationS: 1800 },
        { date: day(1), sport: "running", name: "Old run" },
        { date: day(2), sport: "running", name: "Old long run" },
      ],
    });
    await upload(api, rideOn(0, 1800), "done.fit");
    await call("update_planned_workout", { id: first.created[2].id, status: "skipped", statusNote: "Travel" });

    const rewrite = await call<any>("plan_workouts", {
      replaceDays: true,
      workouts: [
        { date: today, sport: "cycling", name: "New ride for a done day" },
        { date: day(1), sport: "running", name: "New run" },
        { date: day(2), sport: "running", name: "New long run" },
      ],
    });
    expect(rewrite.created.map((workout: any) => workout.name)).toEqual(["New run", "New long run"]);
    expect(rewrite.replaced.map((workout: any) => workout.name)).toEqual(["Old run"]);
    expect(rewrite.protectedDays).toMatchObject([{ date: today, reason: expect.stringMatching(/already completed \(Done ride\)/) }]);
    const names = (await call<any>("list_planned_workouts", { from: today, to: day(2) })).workouts.map((workout: any) => `${workout.name}:${workout.status}`);
    // The completed ride and the skipped run are history; only the open workout was replaced.
    expect(names).toEqual(["Done ride:completed", "New run:planned", "Old long run:skipped", "New long run:planned"]);

    await call("undo_change", { changeId: rewrite.changeId });
    expect((await call<any>("list_planned_workouts", { from: today, to: day(2) })).workouts.map((workout: any) => workout.name)).toEqual(["Done ride", "Old run", "Old long run"]);

    const forced = await call<any>("plan_workouts", { replaceDays: true, allowProtectedDays: true, workouts: [{ date: today, timeOfDay: "18:00", sport: "running", name: "Evening jog" }] });
    expect(forced.created).toHaveLength(1);
    expect((await call<any>("list_planned_workouts", { from: today, to: today })).workouts.map((workout: any) => workout.name)).toEqual(["Evening jog", "Done ride"]);
    await client.close();
  });

  it("moves, skips, edits and deletes planned workouts, and undoes each", async () => {
    const { call, client } = await assistant("edit@example.com");
    const plan = await call<any>("save_plan", { name: "Build", startDate: day(0), endDate: day(20) });
    const made = await call<any>("plan_workouts", { planId: plan.plan.id, workouts: [{ date: day(2), sport: "cycling", name: "Tempo", blocks: MAIN_SET }, { date: day(4), sport: "running", name: "Hills", durationS: 3000 }] });
    const [tempo, hills] = made.created;

    const moved = await call<any>("update_planned_workout", { id: tempo.id, date: day(5), timeOfDay: "07:00" });
    expect(moved.workout).toMatchObject({ date: day(5) });
    await call("undo_change", { changeId: moved.changeId });
    expect(await call<any>("get_planned_workout", { id: tempo.id })).toMatchObject({ date: day(2), timeOfDay: null });

    const skipped = await call<any>("update_planned_workout", { id: hills.id, status: "skipped", statusNote: "Sore calf" });
    expect(skipped.workout.status).toBe("skipped");
    expect((await call<any>("get_plan_compliance", { from: today, to: day(10) })).notDone).toMatchObject([{ name: "Hills", status: "skipped", statusNote: "Sore calf" }]);
    await call("update_planned_workout", { id: hills.id, status: "planned" });
    expect((await call<any>("get_planned_workout", { id: hills.id })).status).toBe("planned");

    // New steps replace the one-off steps; undo puts the old ones back.
    const restepped = await call<any>("update_planned_workout", { id: tempo.id, blocks: [{ steps: [{ endType: "time", endValue: 1200 }] }], name: "Tempo short" });
    expect(await call<any>("get_planned_workout", { id: tempo.id })).toMatchObject({ name: "Tempo short", planned: { durationS: 1200 } });
    await call("undo_change", { changeId: restepped.changeId });
    expect((await call<any>("get_planned_workout", { id: tempo.id })).blocks).toHaveLength(2);
    // An unstructured workout gets steps; undo removes them again.
    const structured = await call<any>("update_planned_workout", { id: hills.id, blocks: [{ repeat: 6, steps: [{ endType: "time", endValue: 60 }, { endType: "time", endValue: 120 }] }] });
    expect((await call<any>("get_planned_workout", { id: hills.id })).structured).toBe(true);
    await call("undo_change", { changeId: structured.changeId });
    expect((await call<any>("get_planned_workout", { id: hills.id })).structured).toBe(false);

    await expect(call("delete_planned_workouts", {})).rejects.toThrow(/Give ids, or both from and to/);
    const removed = await call<any>("delete_planned_workouts", { from: day(0), to: day(10), planId: plan.plan.id });
    expect(removed.deleted).toBe(2);
    await call("undo_change", { changeId: removed.changeId });
    const back = (await call<any>("list_planned_workouts", { planId: plan.plan.id })).workouts;
    expect(back.map((workout: any) => workout.id).sort()).toEqual([tempo.id, hills.id].sort());
    expect((await call<any>("get_planned_workout", { id: tempo.id })).blocks).toHaveLength(2);

    // Deleting the plan removes its open workouts; undo restores plan and workouts.
    const gone = await call<any>("delete_plan", { id: plan.plan.id });
    expect(gone).toMatchObject({ workoutsDeleted: 2, workoutsKeptAsHistory: 0 });
    expect((await call<any>("list_plans")).plans).toEqual([]);
    await call("undo_change", { changeId: gone.changeId });
    expect((await call<any>("list_plans")).plans).toMatchObject([{ name: "Build", workouts: { planned: 2 } }]);
    await client.close();
  });

  it("projects training load from the plan", async () => {
    const { api, call, client } = await assistant("projection@example.com");
    await call("set_athlete_settings", { effectiveFrom: day(-60), ftpW: 200 });
    await upload(api, rideOn(-2, 3600), "hour.fit");
    await call("plan_workouts", { workouts: [{ date: day(1), sport: "cycling", name: "Hard", load: 100 }, { date: day(3), sport: "cycling", name: "No load given" }] });
    const projection = await call<any>("get_projected_load", { to: day(7) });
    expect(projection.days).toHaveLength(8);
    expect(projection.unscoredWorkouts).toBe(1);
    expect(projection.startingFrom.fitness).toBeGreaterThan(0);
    expect(projection.days[1]).toMatchObject({ date: day(1), plannedStress: 100, plannedWorkouts: 1 });
    expect(projection.days[1].fitness).toBeGreaterThan(projection.days[0].fitness);
    expect(projection.days[7].fatigue).toBeLessThan(projection.days[1].fatigue);
    // Form on a day is the fitness minus fatigue it started with.
    expect(projection.days[2].form).toBeCloseTo(projection.days[1].fitness - projection.days[1].fatigue, 0);
    await expect(call("get_projected_load", { to: day(-1) })).rejects.toThrow(/before today/);
    await client.close();
  });
});

describe("sending planned workouts to Intervals.icu", () => {
  let nextId = 5000;
  const events = new Map<string, any>();
  function icuRoutes(athlete: string): Record<string, Reply> {
    return {
      "GET intervals.icu/api/v1/athlete/0": json({ id: athlete, name: "Test" }),
      [`GET intervals.icu/api/v1/athlete/${athlete}/activities`]: json([]),
      [`GET intervals.icu/api/v1/athlete/${athlete}/wellness`]: json([]),
      [`POST intervals.icu/api/v1/athlete/${athlete}/events/bulk`]: (_url, init) => {
        const created = (JSON.parse(String(init.body)) as any[]).map((event) => ({ ...event, id: nextId++ }));
        for (const event of created) events.set(String(event.id), event);
        return json(created);
      },
      [`PUT intervals.icu/api/v1/athlete/${athlete}/events/`]: (url, init) => {
        const id = url.pathname.split("/").pop()!;
        if (!events.has(id)) return new Response("Not found", { status: 404 });
        events.set(id, { ...JSON.parse(String(init.body)), id: Number(id) });
        return json(events.get(id));
      },
      [`DELETE intervals.icu/api/v1/athlete/${athlete}/events/`]: (url) => {
        const id = url.pathname.split("/").pop()!;
        return events.delete(id) ? json({}) : new Response("Not found", { status: 404 });
      },
    };
  }

  it("is off until switched on, then keeps the calendar in step: create, update, remove, with warnings", async () => {
    const { api, userId, call, client } = await assistant("push@example.com");
    routes = icuRoutes("i501");
    expect((await api("/api/connections/intervals_icu/personal", { method: "POST", body: JSON.stringify({ apiKey: "push-key" }) })).status).toBe(200);
    calls.length = 0;

    const made = await call<any>("plan_workouts", {
      workouts: [
        { date: day(1), sport: "cycling", name: "Intervals", blocks: MAIN_SET },
        { date: day(2), timeOfDay: "07:15", sport: "running", name: "Fartlek", blocks: [{ steps: [{ name: "Jog", endType: "lap_button", estimatedSeconds: 600 }, { endType: "time", endValue: 300, targets: [{ metric: "rpe", unit: "absolute", low: 7 }] }] }] },
        { date: day(20), sport: "cycling", name: "Beyond the window", durationS: 3600 },
      ],
    });
    // Connected, but the user has not agreed to send their plan there yet.
    expect(made.push.sendingTo).toEqual([]);
    expect(made.push.notSendingTo).toMatchObject([{ provider: "intervals_icu", reason: expect.stringMatching(/switched off.*enabled: true/) }]);
    expect(count("POST intervals.icu")).toBe(0);

    const on = await call<any>("push_planned_workouts", { provider: "intervals_icu", enabled: true });
    expect(on.services).toMatchObject([{ provider: "intervals_icu", canTakeWorkouts: true, enabled: true, sent: 2, unchanged: 0, removed: 0, failed: [] }]);
    expect(on.services[0].warnings).toMatchObject([{ name: "Fartlek", warnings: [expect.stringMatching(/Step 1 \(Jog\): this step ends on the lap button/), expect.stringMatching(/RPE 7.*no RPE target/)] }]);
    expect(count("POST intervals.icu/api/v1/athlete/i501/events/bulk")).toBe(2);
    const sent = calls.filter((call_) => call_.key.startsWith("POST"));
    expect(sent[0]!.headers.authorization).toBe(`Basic ${Buffer.from("API_KEY:push-key").toString("base64")}`);
    const first = JSON.parse(sent[0]!.body)[0];
    expect(first).toMatchObject({ category: "WORKOUT", type: "Ride", name: "Intervals", start_date_local: `${day(1)}T00:00:00`, external_id: made.created[0].id });
    expect(first.description).toBe("Warm up\n- 10m 50-65%\n\nMain set 3x\n- Hard 5m 100-110%\n- Easy 5m 50%");
    expect(JSON.parse(sent[1]!.body)[0]).toMatchObject({ type: "Run", start_date_local: `${day(2)}T07:15:00` });

    const detail = await call<any>("get_planned_workout", { id: made.created[1].id });
    expect(detail.push).toMatchObject([{ provider: "intervals_icu", state: "pushed", error: null }]);
    expect(detail.push[0].warnings).toHaveLength(2);
    expect((await call<any>("list_planned_workouts")).push.sendingTo).toEqual(["intervals_icu"]);

    // Nothing changed: nothing is sent again.
    calls.length = 0;
    const again = await call<any>("push_planned_workouts");
    expect(again.services[0]).toMatchObject({ sent: 0, unchanged: 2 });
    expect(calls.length).toBe(0);

    // A change is pushed on its own, as an update of the same calendar entry.
    await call("update_planned_workout", { id: made.created[0].id, date: day(3), name: "Intervals moved" });
    expect(calls.map((call_) => call_.key)).toEqual(["PUT intervals.icu/api/v1/athlete/i501/events/5000"]);
    expect(events.get("5000")).toMatchObject({ name: "Intervals moved", start_date_local: `${day(3)}T00:00:00` });

    // Skipping takes it off the calendar; un-skipping puts it back.
    calls.length = 0;
    await call("update_planned_workout", { id: made.created[1].id, status: "skipped" });
    expect(calls.map((call_) => call_.key)).toEqual(["DELETE intervals.icu/api/v1/athlete/i501/events/5001"]);
    expect(events.has("5001")).toBe(false);
    await call("update_planned_workout", { id: made.created[1].id, status: "planned" });
    expect(events.size).toBe(2);

    // Deleting removes the entry; undoing the deletion sends it again.
    calls.length = 0;
    const removed = await call<any>("delete_planned_workouts", { ids: [made.created[0].id] });
    expect(calls.map((call_) => call_.key)).toEqual(["DELETE intervals.icu/api/v1/athlete/i501/events/5000"]);
    await call("undo_change", { changeId: removed.changeId });
    expect([...events.values()].map((event) => event.name).sort()).toEqual(["Fartlek", "Intervals moved"]);

    // An entry the user deleted in Intervals.icu is created again on the next change.
    const pushes = await t.db.select().from(plannedWorkoutPushes).where(eq(plannedWorkoutPushes.userId, userId));
    const gone = pushes.find((push) => push.plannedWorkoutId === made.created[1].id)!;
    events.delete(gone.externalId!);
    await call("update_planned_workout", { id: made.created[1].id, name: "Fartlek again" });
    expect([...events.values()].map((event) => event.name).sort()).toEqual(["Fartlek again", "Intervals moved"]);

    // A provider outage is recorded per workout and retried by the next run.
    const working = routes;
    routes = { ...working, "PUT intervals.icu/api/v1/athlete/i501/events/": new Response("down", { status: 503 }) };
    await call("update_planned_workout", { id: made.created[1].id, name: "Fartlek during outage" });
    expect((await call<any>("get_planned_workout", { id: made.created[1].id })).push).toMatchObject([{ state: "failed", error: expect.stringMatching(/could not be reached/) }]);
    routes = working;
    expect((await t.planning.syncAllPushes())).toBe(1);
    expect((await call<any>("get_planned_workout", { id: made.created[1].id })).push).toMatchObject([{ state: "pushed", error: null }]);
    expect([...events.values()].map((event) => event.name).sort()).toEqual(["Fartlek during outage", "Intervals moved"]);

    // Switching off removes upcoming entries; undoing that switches it back on.
    const off = await call<any>("push_planned_workouts", { provider: "intervals_icu", enabled: false });
    expect(off.services[0]).toMatchObject({ enabled: false, removed: 2 });
    expect(events.size).toBe(0);
    await call("undo_change", { changeId: off.changeId });
    expect(events.size).toBe(2);
    expect(await t.db.select().from(workoutPushSettings).where(eq(workoutPushSettings.userId, userId))).toMatchObject([{ provider: "intervals_icu", enabled: true }]);
    expect(t.jobs.failures).toEqual([]);
    await client.close();
  });

  it("stops sending, and takes upcoming entries back, while the user does not allow activity data to be stored", async () => {
    const { api, userId, call, client } = await assistant("push-consent@example.com");
    routes = icuRoutes("i777");
    expect((await api("/api/connections/intervals_icu/personal", { method: "POST", body: JSON.stringify({ apiKey: "consent-key" }) })).status).toBe(200);
    const made = await call<any>("plan_workouts", { workouts: [{ date: day(1), sport: "cycling", name: "Before withdrawal", blocks: MAIN_SET }] });
    await call("push_planned_workouts", { provider: "intervals_icu", enabled: true });
    const [sent] = await t.db.select().from(plannedWorkoutPushes).where(eq(plannedWorkoutPushes.userId, userId));
    expect(sent).toMatchObject({ state: "pushed" });
    expect(events.has(sent!.externalId!)).toBe(true);

    const consent = (granted: boolean) => api("/api/consents", { method: "POST", body: JSON.stringify({ category: "activity", granted }) });
    expect((await consent(false)).status).toBe(200);
    calls.length = 0;
    // The hourly job (and any change) now takes the upcoming entry back and sends nothing.
    const reports = await t.planning.syncPushes(userId);
    expect(reports).toMatchObject([{ provider: "intervals_icu", pushed: 0, removed: 1 }]);
    expect(calls.map((call_) => call_.key)).toEqual([`DELETE intervals.icu/api/v1/athlete/i777/events/${sent!.externalId}`]);
    expect(events.has(sent!.externalId!)).toBe(false);
    expect(await t.db.select().from(plannedWorkoutPushes).where(eq(plannedWorkoutPushes.userId, userId))).toEqual([]);
    calls.length = 0;
    await t.planning.syncPushes(userId);
    expect(calls).toEqual([]);

    // The assistant is told why, and cannot switch sending on meanwhile.
    const listed = await call<any>("list_planned_workouts");
    expect(listed.push.sendingTo).toEqual([]);
    expect(listed.push.notSendingTo).toMatchObject([{ provider: "intervals_icu", reason: expect.stringMatching(/paused.*Activities/) }]);
    const status = await call<any>("push_planned_workouts");
    expect(status.services[0]).toMatchObject({ enabled: false, reason: expect.stringMatching(/paused/) });
    expect(status.services[0].note).toBeUndefined();
    await expect(call("push_planned_workouts", { provider: "intervals_icu", enabled: true })).rejects.toThrow(/has not allowed/);
    expect(calls).toEqual([]);

    // The plan itself is kept, and is sent again once the user allows the category again.
    expect((await consent(true)).status).toBe(200);
    const back = await t.planning.syncPushes(userId);
    expect(back).toMatchObject([{ provider: "intervals_icu", pushed: 1 }]);
    expect((await call<any>("get_planned_workout", { id: made.created[0].id })).push).toMatchObject([{ provider: "intervals_icu", state: "pushed" }]);
    await client.close();
  });

  it("moves the calendar entry along when a sent workout is moved to a past day", async () => {
    const { api, call, client } = await assistant("push-moved-back@example.com");
    routes = icuRoutes("i555");
    expect((await api("/api/connections/intervals_icu/personal", { method: "POST", body: JSON.stringify({ apiKey: "moved-key" }) })).status).toBe(200);
    const made = await call<any>("plan_workouts", { workouts: [{ date: day(2), sport: "cycling", name: "Tempo", durationS: 3600 }] });
    await call("push_planned_workouts", { provider: "intervals_icu", enabled: true });
    const [push] = (await call<any>("get_planned_workout", { id: made.created[0].id })).push;
    expect(push).toMatchObject({ state: "pushed" });
    const entry = [...events.values()].find((event) => event.name === "Tempo")!;
    expect(entry.start_date_local).toBe(`${day(2)}T00:00:00`);

    // The user did it three days ago after all: the entry must not stay on the day after tomorrow.
    calls.length = 0;
    await call("update_planned_workout", { id: made.created[0].id, date: day(-3) });
    expect(calls.map((call_) => call_.key)).toEqual([`PUT intervals.icu/api/v1/athlete/i555/events/${entry.id}`]);
    expect(events.get(String(entry.id)).start_date_local).toBe(`${day(-3)}T00:00:00`);

    // Once in step, the past entry is left alone.
    calls.length = 0;
    await call("push_planned_workouts");
    await t.planning.syncAllPushes();
    expect(calls.length).toBe(0);
    expect(t.jobs.failures).toEqual([]);
    await client.close();
  });

  it("works with an OAuth token that has calendar access, and explains when it has not", async () => {
    for (const [email, athlete, scope, supported] of [["push-oauth@example.com", "i601", "ACTIVITY:READ,WELLNESS:READ,CALENDAR:WRITE", true], ["push-noscope@example.com", "i602", "ACTIVITY:READ,WELLNESS:READ", false]] as const) {
      const { api, call, client } = await assistant(email);
      const { url } = (await (await api("/api/connections/intervals_icu/authorize")).json()) as { url: string };
      expect(new URL(url).searchParams.get("scope")).toBe("ACTIVITY:READ,WELLNESS:READ,CALENDAR:WRITE");
      routes = { ...icuRoutes(athlete), "POST intervals.icu/api/oauth/token": json({ token_type: "Bearer", access_token: `token-${athlete}`, scope, athlete: { id: athlete } }) };
      const back = await api(`/api/connections/intervals_icu/callback?code=abc&state=${encodeURIComponent(new URL(url).searchParams.get("state")!)}`, { redirect: "manual" });
      expect(back.headers.get("location")).toBe("/settings/data-sources?connected=intervals_icu");
      await call("plan_workouts", { workouts: [{ date: day(1), sport: "running", name: "Easy", description: "Easy hour", durationS: 3600, load: 40 }] });
      calls.length = 0;
      if (supported) {
        const on = await call<any>("push_planned_workouts", { provider: "intervals_icu", enabled: true });
        expect(on.services[0]).toMatchObject({ enabled: true, sent: 1 });
        const sent = calls.find((call_) => call_.key.startsWith("POST"))!;
        expect(sent.headers.authorization).toBe(`Bearer token-${athlete}`);
        expect(JSON.parse(sent.body)[0]).toMatchObject({ description: "Easy hour", moving_time: 3600, icu_training_load: 40 });
      } else {
        await expect(call("push_planned_workouts", { provider: "intervals_icu", enabled: true })).rejects.toThrow(/without permission to change the calendar.*reconnect/);
        const status = await call<any>("push_planned_workouts");
        expect(status.services).toMatchObject([{ provider: "intervals_icu", canTakeWorkouts: false, enabled: false, reason: expect.stringMatching(/reconnect/) }]);
        expect(calls.length).toBe(0);
      }
      await client.close();
    }
  });

  it("says why Garmin cannot take workouts and what to do instead", async () => {
    const { api, call, client } = await assistant("push-garmin@example.com");
    const P = "personal.connectapi.garmin.com";
    routes = { [`GET ${P}`]: json([]) };
    const connected = await api("/api/connections/garmin/personal", { method: "POST", body: JSON.stringify({ apiKey: "gk-1" }) });
    if (connected.status !== 200) {
      // The stand-in above is minimal; without a Garmin connection there is nothing to report on.
      expect((await call<any>("push_planned_workouts")).note).toMatch(/No service is connected/);
      await expect(call("push_planned_workouts", { provider: "garmin", enabled: true })).rejects.toThrow(/garmin is not connected/);
    } else {
      await expect(call("push_planned_workouts", { provider: "garmin", enabled: true })).rejects.toThrow(/Personal API is read-only.*Intervals\.icu.*FIT file/);
      expect((await call<any>("push_planned_workouts")).services).toMatchObject([{ provider: "garmin", canTakeWorkouts: false, reason: expect.stringMatching(/read-only/) }]);
    }
    await client.close();
  });
});

describe("check_in", () => {
  it("reports what is new since the last call, per assistant, and works read-only", async () => {
    const user = await t.createUser("checkin@example.com", [...ALL]);
    const writer = await t.connectAssistant(user.api);
    await writer.call("set_athlete_settings", { effectiveFrom: day(-60), ftpW: 200 });
    await writer.call("plan_workouts", {
      allowProtectedDays: true,
      workouts: [
        { date: day(-1), sport: "cycling", name: "Yesterday's ride", durationS: 1800, load: 40 },
        { date: today, sport: "running", name: "Today's run", durationS: 2400 },
        { date: day(1), sport: "swimming", name: "Tomorrow's swim", description: "Drills" },
      ],
    });
    await upload(user.api, rideOn(-1, 1800), "yesterday.fit");
    await writer.call("log_measurement", { metric: "resting_heart_rate", value: 48 });

    const reader = await t.connectAssistant(user.api, ["data:read"]);
    await expect(reader.call("plan_workouts", { workouts: [{ date: day(1), sport: "running", name: "x" }] })).rejects.toThrow(/read-only/);
    const first = await reader.call<any>("check_in");
    expect(first).toMatchObject({ today, firstCheckIn: true, previousCheckInAt: null, markerMoved: true, nothingNew: false });
    expect(first.newWorkouts).toMatchObject([{ date: day(-1), sport: "cycling", durationS: 1800, planned: { name: "Yesterday's ride", compliance: { durationPct: 100 } } }]);
    expect(first.newWorkouts[0].trainingStress).toBeGreaterThan(0);
    expect(first.recovery).toMatchObject([{ metric: "resting_heart_rate", value: 48, average28d: null, source: "assistant" }]);
    expect(first.plannedVsDone.summary).toMatchObject({ planned: 1, completed: 1, completedPct: 100 });
    expect(first.plannedToday).toMatchObject([{ name: "Today's run", status: "planned" }]);
    expect(first.plannedTomorrow).toMatchObject([{ name: "Tomorrow's swim", description: "Drills" }]);
    expect(first.dataFreshness.sources).toEqual(expect.arrayContaining([expect.objectContaining({ source: "file", latestWorkoutDate: day(-1) }), expect.objectContaining({ source: "assistant", latestDailyValueDate: today })]));
    expect(first.trainingLoad).toMatchObject({ date: today, notes: [] });

    // The marker moved: nothing arrived since, but today's plan is still shown.
    const second = await reader.call<any>("check_in");
    expect(second.previousCheckInAt).toBe(first.checkedInAt);
    expect(second.since).toBe(first.checkedInAt);
    expect(second.newWorkouts).toEqual([]);
    expect(second.firstCheckIn).toBeUndefined();
    expect(second.plannedToday).toHaveLength(1);

    // A lost reply can be read again, and peeking leaves the marker where it is.
    const replay = await reader.call<any>("check_in", { since: first.since, peek: true });
    expect(replay.newWorkouts).toHaveLength(1);
    expect(replay.markerMoved).toBe(false);
    const third = await reader.call<any>("check_in", { peek: true });
    expect(third.since).toBe(second.checkedInAt);
    await expect(reader.call("check_in", { since: "yesterday" })).rejects.toThrow(/not an instant/);
    const capped = await reader.call<any>("check_in", { since: "2020-01-01T00:00:00Z", peek: true });
    expect(capped.note).toMatch(/shortened to the last 30 days/);

    // Each assistant has its own marker.
    const other = await writer.call<any>("check_in");
    expect(other.firstCheckIn).toBe(true);
    expect(other.newWorkouts).toHaveLength(1);
    expect(await t.db.select().from(assistantCheckIns).where(eq(assistantCheckIns.userId, user.userId))).toHaveLength(2);
    // The marker is bookkeeping, not a change to the user's data.
    expect((await writer.call<any>("list_changes")).changes.some((change: any) => change.tool === "check_in")).toBe(false);
    await reader.client.close();
    await writer.client.close();
  });
});

describe("planning inputs: availability, weekly targets and race estimates", () => {
  const weekdayOf = (date: string) => ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(`${date}T00:00:00Z`).getUTCDay()]!;

  it("records the usual training week, shows it in the overview, warns about workouts that do not fit, and undoes", async () => {
    const { userId, call, client } = await assistant("availability@example.com");
    await expect(call("set_availability", { days: [{ day: "tue" }, { day: "tue" }] })).rejects.toThrow(/twice/);
    await expect(call("set_availability", { days: [{ day: "tue" }], longSessionDay: "sun" })).rejects.toThrow(/not one of the days/);
    const first = await call<any>("set_availability", { days: [{ day: "tue", maxMinutes: 60 }, { day: "thu", maxMinutes: 60 }, { day: "sat", maxMinutes: 150 }], longSessionDay: "sat" });
    expect(first.availability).toMatchObject({ restDays: ["mon", "wed", "fri", "sun"], longSessionDay: "sat", maxWeeklyHours: 4.5, weeklyHours: null });
    expect((await call<any>("get_overview")).availability).toMatchObject({ longSessionDay: "sat", days: [{ day: "tue" }, { day: "thu" }, { day: "sat" }] });

    // Find a coming rest day (Monday) and an available day (Tuesday).
    let monday = day(1);
    while (weekdayOf(monday) !== "mon") monday = addDays(monday, 1);
    const planned = await call<any>("plan_workouts", {
      workouts: [
        { date: monday, sport: "running", name: "Rest-day run", durationS: 1800 },
        { date: addDays(monday, 1), sport: "running", name: "Long Tuesday", durationS: 5400 },
      ],
    });
    expect(planned.created).toHaveLength(2);
    expect(planned.availabilityWarnings).toEqual([expect.stringMatching(/rest day.*Rest-day run/), expect.stringMatching(/90 min planned, more than the 60 min/)]);

    const second = await call<any>("set_availability", { days: [{ day: "mon" }], weeklyHours: 3 });
    expect(second.availability).toMatchObject({ days: [{ day: "mon", maxMinutes: null }], weeklyHours: 3, maxWeeklyHours: null });
    await call("undo_change", { changeId: second.changeId });
    const [restored] = await t.db.select().from(trainingAvailability).where(eq(trainingAvailability.userId, userId));
    expect(restored).toMatchObject({ days: first.availability.days, longSessionDay: "sat", weeklyHours: null });
    await call("undo_change", { changeId: first.changeId });
    expect((await call<any>("get_overview")).availability).toBeUndefined();
    await client.close();
  });

  it("generates weekly targets towards a goal, saves them with the plan and compares each week", async () => {
    const { call, client } = await assistant("targets@example.com");
    await expect(call("generate_plan_targets")).rejects.toThrow(/Nothing to plan towards/);
    await call("log_activity", { sport: "running", startAt: `${day(-2)}T07:00:00Z`, durationS: 3600, trainingStress: 60 });
    const goal = await call<any>("set_goal", { name: "Spring 10k", date: day(70), sport: "running", distanceM: 10_000, priority: "A" });
    expect(goal.goal.course).toBeNull();
    // The course: given fields change, null clears one, and undo brings it back.
    const hilly = await call<any>("set_goal", { id: goal.goal.id, courseSurface: "trail", courseProfile: "hilly", elevationGainM: 350 });
    expect(hilly.goal.course).toEqual({ surface: "trail", profile: "hilly", elevationGainM: 350 });
    const noClimb = await call<any>("set_goal", { id: goal.goal.id, elevationGainM: null });
    expect(noClimb.goal.course).toEqual({ surface: "trail", profile: "hilly", elevationGainM: null });
    await call("undo_change", { changeId: noClimb.changeId });
    expect((await call<any>("list_goals")).goals.find((candidate: any) => candidate.id === goal.goal.id).course.elevationGainM).toBe(350);
    expect((await call<any>("get_running_base")).goals[0].course).toMatchObject({ surface: "trail", profile: "hilly" });
    await call("set_goal", { name: "Club 5k", date: day(30), sport: "running", distanceM: 5000, priority: "C" });
    await call("set_availability", { days: [{ day: "tue", maxMinutes: 45 }, { day: "thu", maxMinutes: 45 }, { day: "sat", maxMinutes: 90 }] });

    const targets = await call<any>("generate_plan_targets");
    expect(targets).toMatchObject({ from: today, to: day(70), goal: { name: "Spring 10k" }, weeklyHours: 3 });
    expect(targets.now.fitness).toBeGreaterThan(0);
    expect(targets.weeks.length).toBeGreaterThanOrEqual(10);
    expect(targets.weeks.at(-1).phase).toBe("race");
    expect(targets.weeks.some((week: any) => week.phase === "recovery")).toBe(true);
    // The outline is generic: it tapers by plan length unless the assistant says otherwise.
    expect(targets.weeks.some((week: any) => week.phase === "taper")).toBe(true);
    const noTaper = await call<any>("generate_plan_targets", { taperWeeks: 0 });
    expect(noTaper.weeks.some((week: any) => week.phase === "taper")).toBe(false);
    expect(targets.weeks.at(-1).load).toBeLessThan(targets.weeks.at(-2).load);
    expect(Math.max(...targets.weeks.map((week: any) => week.load))).toBeLessThanOrEqual(180);
    // Nothing is saved by generating.
    expect(await t.db.select().from(trainingPlans).where(eq(trainingPlans.name, "10k plan"))).toEqual([]);

    await expect(call("save_plan", { name: "Bad", startDate: today, endDate: day(70), weeklyTargets: [{ weekStart: addDays(targets.weeks[0].weekStart, 1), phase: "build", load: 100, hours: 2 }] })).rejects.toThrow(/Monday/);
    const plan = await call<any>("save_plan", { name: "10k plan", goalId: goal.goal.id, startDate: today, endDate: day(70), weeklyTargets: targets.weeks });
    expect(plan.plan.weeklyTargets).toHaveLength(targets.weeks.length);
    await call("plan_workouts", { planId: plan.plan.id, workouts: [{ date: day(1), sport: "running", name: "Easy run", durationS: 1800, load: 30 }] });

    const view = await call<any>("get_plan", { id: plan.plan.id });
    expect(view.plan.weeklyTargets).toBeUndefined();
    expect(view.weeks).toHaveLength(targets.weeks.length + (view.weeks.some((week: any) => !week.target) ? 1 : 0));
    const thisWeek = view.weeks.find((week: any) => week.weekStart === targets.weeks[0].weekStart);
    expect(thisWeek.target).toMatchObject({ phase: "build", load: targets.weeks[0].load });
    expect(thisWeek.trainedLoad).toBeGreaterThanOrEqual(0);
    expect(view.weeks.at(-1).trainedLoad).toBeUndefined();

    // Clearing the targets is undoable like any plan change.
    const cleared = await call<any>("save_plan", { id: plan.plan.id, weeklyTargets: null });
    expect(cleared.plan.weeklyTargets).toBeNull();
    await call("undo_change", { changeId: cleared.changeId });
    expect((await call<any>("list_plans")).plans[0].weeklyTargets).toHaveLength(targets.weeks.length);
    await client.close();
  });

  it("estimates race times for running goals from recent best efforts", async () => {
    const { api, call, client } = await assistant("race-estimate@example.com");
    await call("set_goal", { name: "Half", date: day(60), sport: "running", distanceM: 21_097.5 });
    await call("set_goal", { name: "Fondo", date: day(50), sport: "cycling", distanceM: 120_000 });
    expect((await call<any>("list_goals")).goals.find((goal: any) => goal.name === "Half").estimatedTimeS).toBeUndefined();
    // 25 minutes at 4 m/s: 6 km, so a 5 km best of 1250 s.
    await upload(api, buildFit({ start: new Date(`${day(-3)}T00:30:00Z`), seconds: 1500, sport: "running", speed: 4, heartRate: () => 160 }), "run.fit");
    const goalsNow = (await call<any>("list_goals")).goals;
    const half = goalsNow.find((goal: any) => goal.name === "Half");
    expect(half.estimatedTimeS).toBe(Math.round(1250 * (21_097.5 / 5000) ** 1.06));
    expect(half.estimate.note).toMatch(/fastest 5 km/);
    expect(goalsNow.find((goal: any) => goal.name === "Fondo").estimatedTimeS).toBeUndefined();
    await client.close();
  });
});

describe("plan data in the web API, the export and account deletion", () => {
  it("serves the calendar, the plan overview, workout detail and a FIT download, read-only", async () => {
    const { api, call, client } = await assistant("web@example.com");
    const goal = await call<any>("set_goal", { name: "Gran Fondo", date: day(10), sport: "cycling", priority: "B" });
    const plan = await call<any>("save_plan", { name: "Fondo prep", goalId: goal.goal.id, startDate: day(-7), endDate: day(10) });
    const made = await call<any>("plan_workouts", {
      planId: plan.plan.id,
      allowProtectedDays: true,
      workouts: [{ date: day(-1), sport: "cycling", name: "Done ride", durationS: 1800, load: 30 }, { date: day(1), sport: "cycling", name: "Intervals", blocks: MAIN_SET }, { date: day(2), sport: "running", name: "Easy run", description: "By feel" }],
    });
    await upload(api, rideOn(-1, 1800), "done.fit");
    await upload(api, buildFit({ start: new Date(`${day(-3)}T00:30:00Z`), seconds: 900, heartRate: () => 120 }), "unplanned.fit");

    const calendar = (await (await api(`/api/plan/calendar?from=${day(-7)}&to=${day(14)}`)).json()) as any;
    expect(calendar).toMatchObject({ from: day(-7), to: day(14), today });
    expect(calendar.planned.map((workout: any) => workout.name)).toEqual(["Done ride", "Intervals", "Easy run"]);
    expect(calendar.planned[0]).toMatchObject({ status: "completed", compliance: { durationPct: 100 } });
    expect(calendar.activities).toHaveLength(2);
    expect(calendar.goals).toMatchObject([{ name: "Gran Fondo", date: day(10), priority: "B" }]);
    // The range is capped, and defaults apply without parameters.
    expect(((await (await api(`/api/plan/calendar?from=${day(0)}&to=${day(400)}`)).json()) as any).to).toBe(day(61));
    expect((await api("/api/plan/calendar")).status).toBe(200);

    const overview = (await (await api("/api/plan/overview")).json()) as any;
    expect(overview.plan).toMatchObject({ name: "Fondo prep" });
    expect(overview.goal).toMatchObject({ name: "Gran Fondo", daysAway: 10 });
    expect(overview.totals).toMatchObject({ planned: 3, completed: 1 });
    expect(overview.weeks.reduce((sum: number, week: any) => sum + week.workouts, 0)).toBe(3);
    expect(overview.projection.days[0].date).toBe(today);
    expect((await api("/api/plan/overview?planId=00000000-0000-4000-8000-000000000000")).status).toBe(404);

    const detail = (await (await api(`/api/plan/workouts/${made.created[1].id}`)).json()) as any;
    expect(detail).toMatchObject({ name: "Intervals", structured: true });
    expect(detail.blocks).toHaveLength(2);
    expect((await api("/api/plan/workouts/not-an-id")).status).toBe(404);

    const fit = await api(`/api/plan/workouts/${made.created[1].id}/fit`);
    expect(fit.status).toBe(200);
    expect(fit.headers.get("content-disposition")).toContain(`${day(1)}-Intervals.fit`);
    const decoder = new Decoder(Stream.fromBuffer(Buffer.from(await fit.arrayBuffer())));
    expect(decoder.checkIntegrity()).toBe(true);
    expect((decoder.read().messages as any).workoutStepMesgs).toHaveLength(4);
    expect((await api(`/api/plan/workouts/${made.created[2].id}/fit`)).status).toBe(409);

    // Another user sees none of it, and nothing here can be changed over the web API.
    const stranger = await t.createUser("web-stranger@example.com", [...ALL]);
    expect((await stranger.api(`/api/plan/workouts/${made.created[1].id}`)).status).toBe(404);
    expect((await stranger.api(`/api/plan/workouts/${made.created[1].id}/fit`)).status).toBe(404);
    expect(((await (await stranger.api("/api/plan/overview")).json()) as any).plan).toBeNull();
    expect((await t.app.request("/api/plan/calendar")).status).toBe(401);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect((await api(`/api/plan/workouts/${made.created[1].id}`, { method, body: "{}" })).status).toBe(404);
    await client.close();
  });

  it("puts every planning table in the export and deletes all of it with the account", async () => {
    const { api, userId, call, client } = await assistant("plan-export@example.com");
    const goal = await call<any>("set_goal", { name: "Race", date: day(40) });
    const plan = await call<any>("save_plan", { name: "Plan", goalId: goal.goal.id, startDate: day(0), endDate: day(40) });
    await call("save_workout_template", { name: "Library session", sport: "cycling", blocks: MAIN_SET });
    await call("plan_workouts", { planId: plan.plan.id, workouts: [{ date: day(1), sport: "cycling", name: "Inline", blocks: MAIN_SET }] });
    await call("check_in");
    await call("set_availability", { days: [{ day: "sat", maxMinutes: 120 }] });
    await t.db.insert(workoutPushSettings).values({ userId, provider: "intervals_icu", enabled: true });
    await t.db.insert(plannedWorkoutPushes).values({ userId, plannedWorkoutId: "00000000-0000-4000-8000-000000000001", provider: "intervals_icu", state: "pushed", externalId: "77" });
    await client.close();

    const exported = JSON.parse(await (await api("/api/account/export")).text());
    expect(exported.goals).toMatchObject([{ name: "Race" }]);
    expect(exported.trainingPlans).toMatchObject([{ name: "Plan" }]);
    expect(exported.workoutTemplates.map((template: any) => [template.name, template.inLibrary, template.blocks.length])).toEqual([["Library session", true, 2], ["Inline", false, 2]]);
    expect(exported.workoutTemplates[0].blocks[1].steps[0].targets[0]).toMatchObject({ metric: "power", low: 100 });
    expect(exported.plannedWorkouts).toMatchObject([{ name: "Inline", scheduledDate: day(1), status: "planned" }]);
    expect(exported.plannedWorkoutPushes).toMatchObject([{ provider: "intervals_icu", externalId: "77" }]);
    expect(exported.workoutPushSettings).toMatchObject([{ provider: "intervals_icu", enabled: true }]);
    expect(exported.assistantCheckIns).toHaveLength(1);
    expect(exported.trainingAvailability).toMatchObject([{ days: [{ day: "sat", maxMinutes: 120 }] }]);
    expect(exported.goals[0].userId).toBeUndefined();

    expect((await api("/api/account", { method: "DELETE", body: JSON.stringify({ confirmEmail: "plan-export@example.com" }) })).status).toBe(200);
    for (const table of [goals, trainingPlans, workoutTemplates, plannedWorkouts, plannedWorkoutPushes, workoutPushSettings, assistantCheckIns, trainingAvailability]) {
      expect(await t.db.select().from(table).where(eq(table.userId, userId))).toEqual([]);
    }
    // Blocks and steps go with their templates; other users' templates remain.
    const remaining = new Set((await t.db.select({ id: workoutTemplates.id }).from(workoutTemplates)).map((row) => row.id));
    const blocks = await t.db.select().from(workoutTemplateBlocks);
    expect(blocks.every((block) => remaining.has(block.templateId))).toBe(true);
    const blockIds = new Set(blocks.map((block) => block.id));
    expect((await t.db.select().from(workoutTemplateSteps)).every((step) => blockIds.has(step.blockId))).toBe(true);
  });
});
