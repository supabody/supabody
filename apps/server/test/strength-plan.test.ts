import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { plannedWorkouts } from "../src/db/schema/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { encodeWorkoutFit } from "../src/planning/fit.js";
import { pushable } from "../src/planning/push.js";
import { getPlanned } from "../src/planning/store.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ALL = ["activity", "assistant_access"] as const;
const today = localDateInZone(new Date(), "UTC");
const day = (offset: number) => addDays(today, offset);

const fullBody = [
  { exerciseId: "kettlebell swings", name: "Kettlebell Swings", note: "Snap the hips", sets: [{ reps: 15, weightKg: 16 }, { reps: 15, weightKg: 16 }, { reps: 15, weightKg: 16 }] },
  { name: "Goblet Squat", restSeconds: 60, sets: [{ reps: 10, weightKg: 16 }, { reps: 10, weightKg: 16 }] },
  { exerciseId: "Dumbbell_Bench_Press", name: "Dumbbell Bench Press", supersetGroup: "a", sets: [{ reps: 8, weightKg: 13.5, target: { scale: "rir", value: 2 } }, { reps: 8, weightKg: 13.5 }] },
  { name: "Prone Row Rotation", supersetGroup: "A", muscleGroup: "back", equipment: "dumbbell", sets: [{ reps: 10, repsMax: 12, weightKg: 4 }, { reps: 10, weightKg: 4 }] },
  { name: "Side Plank", perSide: true, sets: [{ durationS: 40 }] },
];

describe("strength workouts in the plan", () => {
  it("plans a workout set by set, ties exercises to the library and keeps it readable as steps", async () => {
    const { api, userId } = await t.createUser("strength-plan@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);
    const planned = await call<any>("plan_workouts", { workouts: [{ date: day(1), name: "Full Body", description: "Moved from Monday", strength: fullBody }] });
    const id = planned.created[0].id;
    expect(planned.created[0]).toMatchObject({ sport: "training", name: "Full Body" });
    expect(planned.created[0].planned.durationS).toBeGreaterThan(15 * 60);

    const view = await call<any>("get_planned_workout", { id });
    expect(view).toMatchObject({ subSport: "strength_training", exerciseCount: 5, setCount: 10, source: "assistant", userModified: false, version: 1, description: "Moved from Monday" });
    expect(view.strength.map((e: any) => [e.exerciseId, e.trackingType, e.supersetGroup ?? null])).toEqual([
      // Not a library id, but the library has the exercise under that name.
      [expect.stringMatching(/^(?!kettlebell_swings$)/), "weight_reps", null],
      ["Goblet_Squat", "weight_reps", null],
      ["Dumbbell_Bench_Press", "weight_reps", "A"],
      ["prone_row_rotation", "weight_reps", "A"],
      // The library has a side plank among wger's exercises; its tracking type comes from there.
      [expect.any(String), "duration", null],
    ]);
    expect(view.strength[3]).toMatchObject({ muscleGroup: "back", equipment: "dumbbell", sets: [{ reps: 10, repsMax: 12, weightKg: 4 }, { reps: 10, weightKg: 4 }] });
    expect(view.strength[0].note).toBe("Snap the hips");
    // The same workout as steps, for calendars and devices.
    expect(view.blocks.map((block: any) => block.name)).toContain("Superset A");
    const fit = encodeWorkoutFit(pushable((await getPlanned(t.db, userId, id))!, {}));
    expect(fit.file.length).toBeGreaterThan(100);

    const listed = await call<any>("list_planned_workouts", { from: day(0), to: day(7) });
    expect(listed.workouts[0]).toMatchObject({ exerciseCount: 5, setCount: 10, version: 1 });
    expect(listed.workouts[0].strength).toBeUndefined();

    // Refused input says what is wrong.
    await expect(call("plan_workouts", { workouts: [{ date: day(2), strength: [{ name: "A", supersetGroup: "B", sets: [{ reps: 5 }] }] }] })).rejects.toThrow(/at least two/);
    await expect(call("plan_workouts", { workouts: [{ date: day(2), strength: fullBody, blocks: [{ steps: [{ endType: "open" }] }] }] })).rejects.toThrow(/one of templateId, blocks or strength/);
    await client.close();
  });

  it("reads older plans written as reps steps as exercises and sets", async () => {
    const { api } = await t.createUser("strength-old@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);
    const planned = await call<any>("plan_workouts", {
      workouts: [{ date: day(1), sport: "training", subSport: "strength_training", blocks: [{ repeat: 3, steps: [{ endType: "reps", endValue: 5, strength: { exercise: "Back squat", weightKg: 100 } }, { intensity: "rest", endType: "time", endValue: 180 }] }] }],
    });
    const view = await call<any>("get_planned_workout", { id: planned.created[0].id });
    expect(view.strength).toEqual([{ name: "Back squat", restSeconds: 180, sets: [{ reps: 5, weightKg: 100 }, { reps: 5, weightKg: 100 }, { reps: 5, weightKg: 100 }] }]);
    expect(view).toMatchObject({ exerciseCount: 1, setCount: 3 });
    await client.close();
  });

  it("changes exercises, skips and moves with versions, and undoes each", async () => {
    const { api } = await t.createUser("strength-edit@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);
    const id = (await call<any>("plan_workouts", { workouts: [{ date: day(1), name: "Full Body", strength: fullBody }] })).created[0].id;

    const edited = await call<any>("update_planned_workout", { id, expectedVersion: 1, strength: fullBody.slice(0, 2) });
    expect((await call<any>("get_planned_workout", { id })).strength).toHaveLength(2);
    await expect(call("update_planned_workout", { id, expectedVersion: 1, name: "Stale" })).rejects.toThrow(/version 2/);

    const skipped = await call<any>("skip_planned_workout", { id, note: "Feeling ill", expectedVersion: 2 });
    expect(skipped.workout.status).toBe("skipped");
    await call("skip_planned_workout", { id, unskip: true });
    const moved = await call<any>("move_planned_workout", { id, date: day(3), note: "Moved from tomorrow" });
    expect(moved.workout).toMatchObject({ date: day(3), status: "planned" });
    const after = await call<any>("get_planned_workout", { id });
    expect(after).toMatchObject({ version: 5, statusNote: "Moved from tomorrow" });

    // Undo the move, then the exercise change: content goes back, the version keeps counting.
    await call("undo_change", { changeId: moved.changeId });
    expect(await call<any>("get_planned_workout", { id })).toMatchObject({ date: day(1), version: 6 });
    const changes = await call<any>("list_changes");
    expect(changes.changes.map((change: any) => change.tool)).toEqual(expect.arrayContaining(["skip_planned_workout", "move_planned_workout", "update_planned_workout"]));
    // Earlier changes of the same workout come back one at a time, newest first: the un-skip, then the skip.
    for (let i = 0; i < 2; i++) {
      const latest = (await call<any>("list_changes")).changes.find((change: any) => change.entityId === id && !change.undone);
      expect(latest.tool).toBe("skip_planned_workout");
      await call("undo_change", { changeId: latest.id });
    }
    await call("undo_change", { changeId: edited.changeId });
    expect((await call<any>("get_planned_workout", { id })).strength).toHaveLength(5);
    await client.close();
  });

  it("leaves days the user changed in the app alone unless told to override", async () => {
    const { api, userId } = await t.createUser("strength-mine@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);
    const id = (await call<any>("plan_workouts", { workouts: [{ date: day(2), name: "Mine", strength: fullBody }] })).created[0].id;
    await t.db.update(plannedWorkouts).set({ userModified: true, source: "web" }).where(eq(plannedWorkouts.id, id));

    const rewrite = await call<any>("plan_workouts", { replaceDays: true, workouts: [{ date: day(2), name: "Assistant's", strength: fullBody.slice(0, 1) }, { date: day(4), name: "Other", strength: fullBody.slice(0, 1) }] });
    expect(rewrite.protectedDays).toEqual([{ date: day(2), reason: expect.stringContaining("changed this day") }]);
    expect(rewrite.created.map((w: any) => w.date)).toEqual([day(4)]);
    await expect(call("update_planned_workout", { id, name: "Renamed" })).rejects.toThrow(/overrideUserModified/);
    await expect(call("move_planned_workout", { id, date: day(5) })).rejects.toThrow(/overrideUserModified/);
    expect((await call<any>("skip_planned_workout", { id })).workout.status).toBe("skipped");
    const deleted = await call<any>("delete_planned_workouts", { from: day(0), to: day(7) });
    expect(deleted).toMatchObject({ deleted: 1, keptUserModified: [{ id }] });
    expect((await call<any>("update_planned_workout", { id, status: "planned", name: "Asked to rename", overrideUserModified: true })).workout.name).toBe("Asked to rename");
    const [row] = await t.db.select().from(plannedWorkouts).where(eq(plannedWorkouts.id, id));
    expect(row).toMatchObject({ userId, userModified: true });
    await client.close();
  });

  it("saves a strength workout as a template to plan again", async () => {
    const { api } = await t.createUser("strength-template@example.com", [...ALL]);
    const { call, client } = await t.connectAssistant(api);
    const saved = await call<any>("save_workout_template", { name: "Full Body A", sport: "training", strength: fullBody });
    expect(saved.template).toMatchObject({ subSport: "strength_training", exerciseCount: 5, setCount: 10 });
    const template = (await call<any>("list_workout_templates", { id: saved.template.id })).templates[0];
    expect(template.strength[1].exerciseId).toBe("Goblet_Squat");
    const planned = await call<any>("plan_workouts", { workouts: [{ date: day(1), templateId: saved.template.id }] });
    expect(await call<any>("get_planned_workout", { id: planned.created[0].id })).toMatchObject({ name: "Full Body A", exerciseCount: 5 });
    await expect(call("save_workout_template", { name: "X", sport: "training" })).rejects.toThrow(/blocks or as strength/);
    await client.close();
  });
});
