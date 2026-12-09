import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { strengthSessions, workoutDetails } from "../src/db/schema/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- responses are checked field by field */

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ALL = ["activity", "assistant_access"] as const;
const today = localDateInZone(new Date(), "UTC");
const day = (offset: number) => addDays(today, offset);
type Api = Awaited<ReturnType<typeof t.createUser>>["api"];
const send = async (api: Api, path: string, method = "GET", body?: unknown) => {
  const response = await api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: (await response.json()) as any };
};

const workout = [
  { name: "Goblet Squat", restSeconds: 60, sets: [{ reps: 10, weightKg: 16 }, { reps: 10, weightKg: 16 }] },
  { name: "Dumbbell Bench Press", supersetGroup: "A", sets: [{ reps: 8, weightKg: 14 }] },
  { name: "Bent Over Row", supersetGroup: "A", sets: [{ reps: 10, weightKg: 14 }] },
];

describe("strength workouts in the web app", () => {
  it("runs a planned workout from start to finish and links it to the plan", async () => {
    const { api } = await t.createUser("gym-session@example.com", [...ALL]);
    const { call } = await t.connectAssistant(api);
    const planned = await call<any>("plan_workouts", { workouts: [{ date: day(0), name: "Lower + Push", strength: workout }] });
    const plannedId = planned.created[0].id;

    const started = await send(api, "/api/strength/sessions", "POST", { plannedWorkoutId: plannedId });
    expect(started.status).toBe(201);
    const session = started.body.session;
    expect(session.name).toBe("Lower + Push");
    expect(session.state.exercises.map((e: any) => [e.name, e.sets.length, e.supersetGroup])).toEqual([
      ["Goblet Squat", 2, null],
      ["Dumbbell Bench Press", 1, "A"],
      ["Bent Over Row", 1, "A"],
    ]);
    expect(session.state.exercises[0].sets[0]).toMatchObject({ weightKg: 16, reps: 10, done: false });
    // Only one at a time.
    expect((await send(api, "/api/strength/sessions", "POST", {})).status).toBe(409);
    expect((await send(api, "/api/strength/session")).body.session.id).toBe(session.id);

    // Log: both squat sets (the second heavier), the bench set; the row is left undone.
    const state = structuredClone(session.state);
    state.exercises[0].sets[0].done = true;
    state.exercises[0].sets[1] = { ...state.exercises[0].sets[1], weightKg: 18, done: true };
    state.exercises[1].sets[0].done = true;
    const saved = await send(api, `/api/strength/sessions/${session.id}`, "PUT", { version: session.version, state });
    expect(saved.status).toBe(200);
    expect(saved.body.session.version).toBe(session.version + 1);
    // A save from an older copy is turned away with the latest.
    const stale = await send(api, `/api/strength/sessions/${session.id}`, "PUT", { version: session.version, state: session.state });
    expect(stale.status).toBe(409);
    expect(stale.body.session.version).toBe(session.version + 1);

    const finished = await send(api, `/api/strength/sessions/${session.id}/finish`, "POST", { rating: "good", notes: "Felt strong" });
    expect(finished.status).toBe(200);
    const activityId = finished.body.activityId;
    const activity = await call<any>("get_activity", { id: activityId });
    expect(activity.strength.map((e: any) => [e.name, e.sets.length])).toEqual([
      ["Goblet Squat", 2],
      ["Dumbbell Bench Press", 1],
    ]);
    const [details] = await t.db.select().from(workoutDetails).where(eq(workoutDetails.eventId, activityId));
    expect(details).toMatchObject({ feel: 4, notes: "Felt strong" });
    const [row] = await t.db.select().from(strengthSessions).where(eq(strengthSessions.id, session.id));
    expect(row).toMatchObject({ status: "finished", eventId: activityId });

    const plan = await call<any>("get_planned_workout", { id: plannedId });
    expect(plan.status).toBe("completed");
    expect(plan.completed.activityId).toBe(activityId);

    // Last time, for the next workout.
    const last = await send(api, "/api/strength/exercises/last", "POST", { keys: ["Goblet_Squat", "Bent Over Row"] });
    expect(last.body.last.Goblet_Squat).toMatchObject({ date: today, sets: [{ weightKg: 16, reps: 10 }, { weightKg: 18, reps: 10 }] });
    expect(last.body.last["Bent Over Row"]).toBeUndefined();

    // The assistant sees the finish as a change by the web app and can undo it.
    const changes = (await call<any>("list_changes")).changes;
    const created = changes.find((change: any) => change.entityId === activityId);
    expect(created).toMatchObject({ by: "app", tool: "web: finish workout" });
    await call("undo_change", { changeId: created.id });
    expect((await call<any>("list_activities", { from: day(-1), to: day(1) })).activities).toHaveLength(0);
  });

  it("turns away a finish with nothing logged, and discards", async () => {
    const { api } = await t.createUser("gym-empty@example.com", [...ALL]);
    const session = (await send(api, "/api/strength/sessions", "POST", { name: "Quick one" })).body.session;
    expect(session.state.exercises).toEqual([]);
    const refused = await send(api, `/api/strength/sessions/${session.id}/finish`, "POST", {});
    expect(refused).toMatchObject({ status: 422, body: { error: "nothing_logged" } });
    expect((await send(api, `/api/strength/sessions/${session.id}/discard`, "POST")).status).toBe(200);
    expect((await send(api, "/api/strength/session")).body.session).toBeNull();
    // Someone else's session is not found.
    const other = await t.createUser("gym-other@example.com", [...ALL]);
    expect((await send(other.api, `/api/strength/sessions/${session.id}`)).status).toBe(404);
  });

  it("lets the user edit, skip and move planned strength days, which the assistant then leaves alone", async () => {
    const { api } = await t.createUser("gym-plan@example.com", [...ALL]);
    const { call } = await t.connectAssistant(api);
    const planned = await call<any>("plan_workouts", { workouts: [{ date: day(1), name: "Upper", strength: workout.slice(1) }] });
    const id = planned.created[0].id;

    const edited = await send(api, `/api/strength/plan/workouts/${id}`, "PUT", { expectedVersion: 1, name: "Upper (mine)", strength: [{ name: "Push Up", sets: [{ reps: 12 }, { reps: 12 }] }] });
    expect(edited.status).toBe(200);
    let view = await call<any>("get_planned_workout", { id });
    expect(view).toMatchObject({ name: "Upper (mine)", userModified: true, version: 2, exerciseCount: 1 });
    // An edit based on an old copy is refused.
    expect((await send(api, `/api/strength/plan/workouts/${id}`, "PUT", { expectedVersion: 1, strength: workout })).status).toBe(409);
    // The assistant cannot change it without being told to.
    await expect(call("update_planned_workout", { id, name: "Assistant's" })).rejects.toThrow(/changed this workout in the Supabody app/);

    const moved = await send(api, `/api/strength/plan/workouts/${id}/move`, "POST", { expectedVersion: 2, date: day(2) });
    expect(moved.status).toBe(200);
    const skipped = await send(api, `/api/strength/plan/workouts/${id}/skip`, "POST", { expectedVersion: 3 });
    expect(skipped.status).toBe(200);
    view = await call<any>("get_planned_workout", { id });
    expect(view).toMatchObject({ date: day(2), status: "skipped", version: 4 });
    expect((await send(api, `/api/strength/plan/workouts/${id}/skip`, "POST", { expectedVersion: 4, unskip: true })).status).toBe(200);

    // Undo works on web changes like on the assistant's: take back the unskip.
    const latest = (await call<any>("list_changes")).changes.find((change: any) => change.entityId === id && !change.undone);
    await call("undo_change", { changeId: latest.id });
    expect((await call<any>("get_planned_workout", { id })).status).toBe("skipped");

    // A workout on an empty day, from scratch.
    const added = await send(api, "/api/strength/plan/workouts", "POST", { date: day(3), name: "Arms", strength: [{ name: "Barbell Curl", sets: [{ reps: 10, weightKg: 25 }] }] });
    expect(added.status).toBe(201);
    expect(await call<any>("get_planned_workout", { id: added.body.id })).toMatchObject({ name: "Arms", source: "web", userModified: true });

    // Endurance days stay with the assistant.
    const run = await call<any>("plan_workouts", { workouts: [{ date: day(4), sport: "running", name: "Easy run", durationS: 1800 }] });
    expect((await send(api, `/api/strength/plan/workouts/${run.created[0].id}/skip`, "POST", { expectedVersion: 1 })).status).toBe(422);
  });

  it("saves workouts for later and starts one", async () => {
    const { api } = await t.createUser("gym-favourites@example.com", [...ALL]);
    const { call } = await t.connectAssistant(api);
    const saved = await send(api, "/api/strength/favourites", "POST", { name: "Legs A", strength: workout.slice(0, 1) });
    expect(saved.status).toBe(201);
    const list = (await send(api, "/api/strength/favourites")).body.favourites;
    expect(list).toMatchObject([{ id: saved.body.id, name: "Legs A", exerciseCount: 1, setCount: 2 }]);
    expect((await call<any>("list_workout_templates", {})).templates.map((x: any) => x.name)).toContain("Legs A");

    const session = (await send(api, "/api/strength/sessions", "POST", { templateId: saved.body.id })).body.session;
    expect(session).toMatchObject({ name: "Legs A", plannedWorkoutId: null });
    expect(session.state.exercises[0].sets).toHaveLength(2);
    await send(api, `/api/strength/sessions/${session.id}/discard`, "POST");

    const removed = await send(api, `/api/strength/favourites/${saved.body.id}`, "DELETE");
    expect(removed.status).toBe(200);
    expect((await send(api, "/api/strength/favourites")).body.favourites).toEqual([]);
    await call("undo_change", { changeId: removed.body.changeId });
    expect((await send(api, "/api/strength/favourites")).body.favourites).toHaveLength(1);
  });

  it("searches the library, with recent exercises first", async () => {
    const { api } = await t.createUser("gym-search@example.com", [...ALL]);
    const found = await send(api, "/api/strength/exercises?q=goblet%20squat");
    expect(found.body.results[0]).toMatchObject({ name: "Goblet Squat" });
    const detail = await send(api, `/api/strength/exercises/${encodeURIComponent(found.body.results[0].exerciseId)}`);
    expect(detail.body).toMatchObject({ found: true, name: "Goblet Squat" });
    expect((await send(api, "/api/strength/exercises/nothing_like_this")).status).toBe(404);
  });

  it("puts sessions in the data export", async () => {
    const { api } = await t.createUser("gym-export@example.com", [...ALL]);
    await send(api, "/api/strength/sessions", "POST", { name: "Exported" });
    const exported = (await (await api("/api/account/export")).json()) as any;
    expect(exported.strengthSessions).toMatchObject([{ name: "Exported", status: "in_progress" }]);
  });
});
