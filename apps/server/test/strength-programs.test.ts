import { findProgram, programCalendar } from "@supabody/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { plannedWorkouts, programEnrollments } from "../src/db/schema/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { scheduleActivePrograms } from "../src/strength/programs.js";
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
const weights = (view: any) => view.strength.flatMap((exercise: any) => exercise.sets.map((set: any) => set.weightKg ?? null));

const squatByPercent = [
  {
    exerciseId: "Barbell_Squat",
    name: "Back squat",
    sets: [
      { reps: 5, load: { percent: 75, basis: "trainingMax" } },
      { reps: 5, load: { percent: 85, basis: "trainingMax" } },
    ],
  },
  { name: "Plank", sets: [{ durationS: 30 }] },
];

describe("lifter maxes", () => {
  it("works out planned weights from the max, follows changes, and undoes them", async () => {
    const { api } = await t.createUser("maxes@example.com", [...ALL]);
    const { call } = await t.connectAssistant(api);
    // No max yet: the sets have no weight.
    const planned = await call<any>("plan_workouts", { workouts: [{ date: day(2), name: "Squat day", strength: squatByPercent }] });
    const id = planned.created[0].id;
    expect(weights(await call<any>("get_planned_workout", { id }))).toEqual([null, null, null]);

    // 1RM 140, training max 90% = 126: 75% = 94.5 → 95, 85% = 107.1 → 107.5.
    const set = await call<any>("update_max", { exerciseId: "barbell squat", oneRepMaxKg: 140 });
    expect(set.max).toMatchObject({ exerciseId: "Barbell_Squat", trainingMaxPct: 90, trainingMaxKg: 126 });
    expect(set.updatedPlannedWorkouts).toBe(1);
    let view = await call<any>("get_planned_workout", { id });
    expect(weights(view)).toEqual([95, 107.5, null]);
    expect(view.strength[0].sets[0].load).toEqual({ percent: 75, basis: "trainingMax" });

    // A new max moves the weights; undoing it puts them back.
    const raised = await call<any>("update_max", { exerciseId: "Barbell_Squat", oneRepMaxKg: 150, trainingMaxPct: 85 });
    view = await call<any>("get_planned_workout", { id });
    expect(weights(view)).toEqual([95, 107.5, null]); // 127.5 TM: 95.6 → 95, 108.4 → 107.5
    await call("update_max", { exerciseId: "Barbell_Squat", oneRepMaxKg: 160, trainingMaxPct: 85 });
    expect(weights(await call<any>("get_planned_workout", { id }))).toEqual([102.5, 115, null]);
    const changes = (await call<any>("list_changes")).changes;
    const last = changes.find((change: any) => change.tool === "update_max" && change.id !== raised.changeId && change.id !== set.changeId);
    await call("undo_change", { changeId: last.id });
    expect(weights(await call<any>("get_planned_workout", { id }))).toEqual([95, 107.5, null]);

    // Read back with the estimate from the user's own sets.
    await call("log_strength_workout", { startAt: `${day(-3)}T18:00:00`, durationS: 3600, exercises: [{ name: "Barbell Squat", canonicalExerciseId: "Barbell_Squat", sets: [{ reps: 5, weightKg: 120 }] }] });
    const settings = await call<any>("get_athlete_settings");
    expect(settings.strengthMaxes).toEqual([expect.objectContaining({ exerciseId: "Barbell_Squat", oneRepMaxKg: 150, trainingMaxPct: 85, estimatedFromHistory: { kg: 140, date: day(-3) } })]);
    expect(settings.weightStepKg).toBe(2.5);

    // A 5 kg step from the web rounds again.
    const step = await send(api, "/api/strength/weight-step", "PUT", { weightStepKg: 5 });
    expect(step.body).toMatchObject({ weightStepKg: 5, updatedPlannedWorkouts: 1 });
    expect(weights(await call<any>("get_planned_workout", { id }))).toEqual([95, 110, null]);

    // The web app sets and removes maxes too; a workout started from the plan carries the weights.
    const web = await send(api, "/api/strength/maxes", "PUT", { exerciseId: "Barbell_Squat", oneRepMaxKg: 100, trainingMaxPct: 100 });
    expect(web.status).toBe(200);
    expect((await send(api, "/api/strength/maxes")).body.maxes[0]).toMatchObject({ oneRepMaxKg: 100, source: "web" });
    const session = (await send(api, "/api/strength/sessions", "POST", { plannedWorkoutId: id })).body.session;
    expect(session.state.exercises[0].sets.map((s: any) => s.weightKg)).toEqual([75, 85]);
    await send(api, `/api/strength/sessions/${session.id}/discard`, "POST");
    expect((await send(api, "/api/strength/maxes/Barbell_Squat", "DELETE")).body.removed).toBe(1);
    expect((await send(api, "/api/strength/maxes")).body.maxes).toEqual([]);
  });
});

describe("strength programs", () => {
  it("plans a program ahead, leaves days that have a strength workout, stops, and undoes", async () => {
    const { api } = await t.createUser("programs@example.com", [...ALL]);
    const { call } = await t.connectAssistant(api);
    const listed = await call<any>("get_programs");
    expect(listed.programs.map((program: any) => program.id)).toEqual(["beginner-barbell-3", "push-pull-legs-3", "upper-lower-4", "wave-4"]);
    expect(listed.current).toBeNull();
    expect(listed.programs[0].missingMaxes.map((lift: any) => lift.exerciseId)).toContain("Barbell_Squat");
    const detail = await call<any>("get_program", { programId: "beginner-barbell-3" });
    expect(detail.firstWeek.map((workout: any) => workout.name)).toEqual(["Full body A", "Full body B", "Full body A"]);
    expect(detail.missingMaxes.map((lift: any) => lift.exerciseId)).toContain("Barbell_Squat");

    await call("update_max", { exerciseId: "Barbell_Squat", oneRepMaxKg: 100 });
    const program = findProgram("beginner-barbell-3")!;
    const weekdays = [1, 3, 5];
    const calendar = programCalendar(program, today, weekdays);
    // A strength day of the assistant's own on the first program day stays.
    const mine = await call<any>("plan_workouts", { workouts: [{ date: calendar[0]!.date, name: "My own", strength: [{ name: "Push Up", sets: [{ reps: 10 }] }] }] });

    const started = await call<any>("start_program", { programId: "beginner-barbell-3", weekdays });
    const inWindow = calendar.filter((slot) => slot.date <= day(41));
    expect(started.plannedWorkouts).toBe(inWindow.length - 1);
    expect(started.leftOutBecauseDayHadStrengthWorkout).toEqual([calendar[0]!.date]);
    await expect(call("start_program", { programId: "wave-4" })).rejects.toThrow(/already follows/);

    const days = await t.db.select().from(plannedWorkouts).where(eq(plannedWorkouts.programEnrollmentId, started.enrollmentId));
    expect(days.every((row) => row.source === "program" && !row.userModified)).toBe(true);
    const second = days.find((row) => row.programSession === 1)!;
    const view = await call<any>("get_planned_workout", { id: second.id });
    expect(view.name).toBe("Full body B");
    // Squat, week 1 at 75% of a 90 kg training max = 67.5; warm-ups at 38% and 53%.
    expect(view.strength[0].sets.map((set: any) => set.weightKg)).toEqual([35, 47.5, 67.5, 67.5, 67.5]);

    // The hourly job adds nothing new inside the window.
    await scheduleActivePrograms(t.db);
    expect((await t.db.select().from(plannedWorkouts).where(eq(plannedWorkouts.programEnrollmentId, started.enrollmentId))).length).toBe(days.length);

    const current = (await send(api, "/api/strength/programs")).body.current;
    expect(current).toMatchObject({ programId: "beginner-barbell-3", week: 1, weeks: 12, sessions: 36 });

    // A day the user edits stays when the program stops.
    await send(api, `/api/strength/plan/workouts/${second.id}`, "PUT", { expectedVersion: view.version, strength: [{ name: "Push Up", sets: [{ reps: 12 }] }] });
    const stopped = await send(api, "/api/strength/program/stop", "POST");
    expect(stopped.body.removedPlannedWorkouts).toBe(days.length - 1);
    const left = await t.db.select().from(plannedWorkouts).where(eq(plannedWorkouts.programEnrollmentId, started.enrollmentId));
    expect(left.map((row) => row.id)).toEqual([second.id]);
    expect((await call<any>("get_planned_workout", { id: mine.created[0].id })).name).toBe("My own");

    // Undo the stop: the days come back and the program runs again; undo the start: they go.
    const changes = (await call<any>("list_changes")).changes;
    const stop = changes.find((change: any) => change.tool === "web: stop program");
    expect(stop.by).toBe("app");
    await call("undo_change", { changeId: stop.id });
    expect((await t.db.select().from(plannedWorkouts).where(eq(plannedWorkouts.programEnrollmentId, started.enrollmentId))).length).toBe(days.length);
    const [enrollment] = await t.db.select().from(programEnrollments).where(eq(programEnrollments.id, started.enrollmentId));
    expect(enrollment!.status).toBe("active");
    await call("undo_change", { changeId: started.changeId });
    expect(await t.db.select().from(programEnrollments).where(eq(programEnrollments.id, started.enrollmentId))).toEqual([]);
    const [owner] = await t.db.select({ userId: plannedWorkouts.userId }).from(plannedWorkouts).where(eq(plannedWorkouts.id, second.id));
    const remaining = await t.db.select().from(plannedWorkouts).where(eq(plannedWorkouts.userId, owner!.userId));
    // Left: the assistant's own day and the program day the user changed.
    expect(remaining.map((row) => row.name).sort()).toEqual(["Full body B", "My own"]);

    // The web app can start one too, and the export carries both tables.
    const web = await send(api, "/api/strength/programs/push-pull-legs-3/start", "POST", { startDate: day(1) });
    expect(web.status).toBe(201);
    const exported = (await send(api, "/api/account/export")).body;
    expect(exported.programEnrollments).toMatchObject([{ programId: "push-pull-legs-3", status: "active", weekdays: [1, 3, 5] }]);
    expect(exported.lifterMaxes).toMatchObject([{ exerciseId: "Barbell_Squat", oneRepMaxKg: 100 }]);
  });

  it("refuses bad weekdays and past starts", async () => {
    const { api } = await t.createUser("programs-bad@example.com", [...ALL]);
    const { call } = await t.connectAssistant(api);
    await expect(call("start_program", { programId: "upper-lower-4", weekdays: [1, 2, 3] })).rejects.toThrow(/4 different weekdays/);
    await expect(call("start_program", { programId: "upper-lower-4", startDate: day(-1) })).rejects.toThrow(/past/);
    await expect(call("start_program", { programId: "nope" })).rejects.toThrow(/No program/);
  });
});

describe("strength summary, progress and the workout in progress", () => {
  it("counts sets per muscle, charts an exercise, and shows the session to the assistant", async () => {
    const { api } = await t.createUser("summary@example.com", [...ALL]);
    const { call } = await t.connectAssistant(api);
    await call("log_strength_workout", {
      startAt: `${today}T07:00:00`,
      durationS: 3000,
      exercises: [
        { name: "Barbell Squat", canonicalExerciseId: "Barbell_Squat", sets: [{ reps: 5, weightKg: 60, setType: "warm_up" }, { reps: 5, weightKg: 100, repeat: 3 }] },
        { name: "Mystery move", sets: [{ reps: 10 }] },
      ],
    });
    const summary = await call<any>("get_strength_summary", {});
    expect(summary.totals).toMatchObject({ workouts: 1, workSets: 4, volumeKg: 1500 });
    expect(summary.totals.setsByMuscle.quadriceps).toBe(3);
    expect(summary.totals.setsByMuscleGroup.legs).toBeGreaterThanOrEqual(3);
    expect(summary.exercisesWithoutMuscles).toEqual([{ name: "Mystery move", sets: 1 }]);
    const web = await send(api, "/api/strength/summary?weeks=1");
    expect(web.body.weeks).toHaveLength(1);
    expect(web.body.weeks[0].workSets).toBe(4);

    const progress = await send(api, "/api/strength/exercises/Barbell_Squat/progress");
    expect(progress.body.sessions).toHaveLength(1);
    expect(progress.body.sessions[0].estimatedOneRepMaxKg).toBeCloseTo(116.7, 1);
    const both = await call<any>("get_strength_progress", { exercises: ["Barbell_Squat", "Bench press"] });
    expect(both.exercises.map((entry: any) => entry.found ?? true)).toEqual([true, false]);

    expect(await call<any>("get_active_session")).toEqual({ inProgress: false });
    const session = (await send(api, "/api/strength/sessions", "POST", { name: "Evening" })).body.session;
    const state = { exercises: [{ key: "k1", exerciseId: "Pushups", name: "Pushups", note: null, userNote: "Slow", supersetGroup: null, restSeconds: 60, perSide: false, trackingType: "bodyweight_reps", muscleGroup: "chest", equipment: "bodyweight", sets: [{ key: "s1", setType: "normal", planned: null, weightKg: null, reps: 12, durationS: null, distanceM: null, done: true }, { key: "s2", setType: "normal", planned: null, weightKg: null, reps: 12, durationS: null, distanceM: null, done: false }] }] };
    const saved = await send(api, `/api/strength/sessions/${session.id}`, "PUT", { version: session.version, state });
    expect(saved.status).toBe(200);
    const active = await call<any>("get_active_session");
    expect(active).toMatchObject({ inProgress: true, name: "Evening", setsLogged: 1, setsTotal: 2, exercises: [{ name: "Pushups", userNote: "Slow" }] });
  });
});
