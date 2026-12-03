import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, plannedWorkouts } from "../src/db/schema/index.js";
import type { CanonicalWorkout } from "../src/ingest/canonical.js";
import { parseActivityFile } from "../src/ingest/files/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { createIngestContext, writeBatch } from "../src/ingest/writer.js";
import { runSteps } from "../src/jobs/housekeeping.js";
import { markMissedPlanned, rematchPlanned } from "../src/planning/match.js";
import { createLimiter } from "../src/planning/push.js";
import { buildStrengthFit } from "./fixtures-training.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */

/**
 * Cases where two features meet: strength training and duplicate handling, undo across
 * kinds of edit, matching and source ranking, compliance figures and the hourly job.
 */
let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ALL = ["activity", "health_metrics", "sleep", "body", "assistant_access"] as const;
const today = localDateInZone(new Date(), "UTC");
const day = (offset: number) => addDays(today, offset);

async function assistant(email: string) {
  const user = await t.createUser(email, [...ALL]);
  return { ...user, ...(await t.connectAssistant(user.api)) };
}

/** A workout as a device would deliver it, without exercises. */
function recorded(externalId: string, date: string, time: string, sport = "training", subSport = "strength_training"): CanonicalWorkout {
  const startAt = new Date(`${date}T${time}:00Z`);
  return { externalId, startAt, endAt: new Date(startAt.getTime() + 3_600_000), utcOffsetSeconds: 0, entryMethod: "device", name: "Recorded", sport, subSport, summary: { elapsedTimeS: 3600, movingTimeS: 3600 } } as CanonicalWorkout;
}
const deliver = async (userId: string, provider: string, workout: CanonicalWorkout) => (await writeBatch(await createIngestContext(t.db, userId, { provider }), { workouts: [workout] })).workoutIds[0]!;
const DEADLIFT = [{ name: "Deadlift", sets: [{ reps: 5, weightKg: 140 }] }];

describe("strength exercises and a second recording of the same session", () => {
  it("moves exercises the assistant logged to the watch's recording when that arrives later", async () => {
    const { userId, call, client } = await assistant("strength-then-watch@example.com");
    const logged = await call<any>("log_strength_workout", { startAt: `${day(-1)}T10:00`, durationS: 3600, exercises: DEADLIFT });
    expect(logged.warning).toBeUndefined();

    const watchId = await deliver(userId, "garmin", recorded("g-1", day(-1), "10:00"));
    const listed = await call<any>("list_activities", { from: day(-1), to: day(-1) });
    expect(listed.activities.map((activity: any) => activity.id)).toEqual([watchId]);
    expect((await call<any>("get_activity", { id: watchId })).strength).toMatchObject([{ name: "Deadlift", sets: [{ reps: 5, weightKg: 140 }] }]);
    expect((await call<any>("get_strength_progress", {})).exercises).toMatchObject([{ name: "Deadlift", sessions: 1 }]);
    expect((await call<any>("get_strength_progress", { exercise: "deadlift" })).sessions).toMatchObject([{ activityId: watchId }]);

    // They count as an edit of the watch's recording: a later delivery with its own sets does not replace them.
    const [stored] = await t.db.select().from(events).where(eq(events.id, watchId));
    expect(stored!.editedFields).toContain("strength");
    await deliver(userId, "garmin", { ...recorded("g-1", day(-1), "10:00"), strength: [{ name: "Unknown lift", sets: [{ reps: 1 }] }] } as CanonicalWorkout);
    expect((await call<any>("get_activity", { id: watchId })).strength.map((exercise: any) => exercise.name)).toEqual(["Deadlift"]);
    await client.close();
  });

  it("moves them as well when the watch's recording was there first, and says so", async () => {
    const { userId, call, client } = await assistant("watch-then-strength@example.com");
    const watchId = await deliver(userId, "garmin", recorded("g-2", day(-1), "10:00"));
    const logged = await call<any>("log_strength_workout", { startAt: `${day(-1)}T10:10`, durationS: 3000, exercises: DEADLIFT });
    expect(logged.warning).toMatch(new RegExp(`exercises were added to activity ${watchId}`));
    expect((await call<any>("get_activity", { id: watchId })).strength).toHaveLength(1);
    expect((await call<any>("get_strength_progress", {})).exercises).toMatchObject([{ name: "Deadlift" }]);

    // A recording that has its own exercises keeps them; the warning then says what to do.
    const second = await call<any>("log_strength_workout", { startAt: `${day(-1)}T10:05`, durationS: 3300, exercises: [{ name: "Squat", sets: [{ reps: 5, weightKg: 100 }] }] });
    expect(second.warning).toMatch(/already has exercises.*undo_change.*set_strength_exercises/);
    expect((await call<any>("get_activity", { id: watchId })).strength.map((exercise: any) => exercise.name)).toEqual(["Deadlift"]);
    await client.close();
  });
});

describe("undo of one kind of edit keeps the protection of another", () => {
  const file = () => buildStrengthFit({ start: new Date("2026-11-20T17:00:00Z"), sets: [{ category: "benchPress", subtype: 1, reps: 8, weightKg: 80, durationS: 40 }, { durationS: 90 }, { category: "plank", durationS: 60 }] });
  const resync = async (userId: string) => writeBatch(await createIngestContext(t.db, userId, { provider: "file" }), { workouts: parseActivityFile("fit", file()) });
  const edited = async (id: string) => (await t.db.select().from(events).where(eq(events.id, id)))[0]!.editedFields;

  it("undoing a rename leaves corrected exercises protected from the next sync", async () => {
    const { userId, call, client } = await assistant("undo-rename@example.com");
    const id = (await resync(userId)).workoutIds[0]!;
    const renamed = await call<any>("update_activity", { id, name: "Gym" });
    await call("set_strength_exercises", { id, exercises: [{ name: "Squat", sets: [{ reps: 5, weightKg: 100 }] }] });
    await call("undo_change", { changeId: renamed.changeId });
    expect(await edited(id)).toEqual(["strength"]);
    await resync(userId);
    expect((await call<any>("get_activity", { id })).strength.map((exercise: any) => exercise.name)).toEqual(["Squat"]);
    await client.close();
  });

  it("undoing corrected exercises leaves a rename protected from the next sync", async () => {
    const { userId, call, client } = await assistant("undo-strength@example.com");
    const id = (await resync(userId)).workoutIds[0]!;
    const corrected = await call<any>("set_strength_exercises", { id, exercises: [{ name: "Squat", sets: [{ reps: 5, weightKg: 100 }] }] });
    await call("update_activity", { id, name: "Gym", sport: "training", subSport: "strength_training" });
    await call("undo_change", { changeId: corrected.changeId });
    expect((await edited(id)).sort()).toEqual(["name", "sport"]);
    await deliver(userId, "file", { ...parseActivityFile("fit", file())[0]!, name: "Renamed by the device" });
    const activity = await call<any>("get_activity", { id });
    expect(activity.name).toBe("Gym");
    // The exercises are the device's again, and open to its next delivery.
    expect(activity.strength.map((exercise: any) => exercise.name)).toEqual(["Barbell bench press", "Plank"]);
    await client.close();
  });
});

describe("planned workouts against completed ones", () => {
  it("keeps a hand-made link to an activity days away, and to the shown copy of a hidden one", async () => {
    const { userId, call, client } = await assistant("manual-link@example.com");
    const run = await call<any>("log_activity", { sport: "running", startAt: `${day(-2)}T07:00`, durationS: 3600 });
    const made = await call<any>("plan_workouts", { allowProtectedDays: true, workouts: [{ date: day(-7), sport: "running", name: "Long run", durationS: 3600 }, { date: day(-14), sport: "cycling", name: "Ride", durationS: 3600 }] });
    const [longRun, ride] = made.created;
    expect(longRun.status).toBe("missed");

    const linked = await call<any>("update_planned_workout", { id: longRun.id, completedActivityId: run.activity.id });
    expect(linked.workout.status).toBe("completed");
    // Settling the planned day alone (as the hourly job does) leaves the link in place.
    await rematchPlanned(t.db, userId, { dates: [day(-7)] });
    expect((await call<any>("get_planned_workout", { id: longRun.id })).completed).toMatchObject({ activityId: run.activity.id, matchedBy: "manual" });

    // Two sources recorded one ride; the assistant names the copy that is hidden.
    const shown = await deliver(userId, "garmin", recorded("g-ride", day(-10), "08:00", "cycling", "generic"));
    const hidden = await deliver(userId, "intervals_icu", recorded("i-ride", day(-10), "08:00", "cycling", "generic"));
    expect((await t.db.select().from(events).where(eq(events.id, hidden)))[0]!.duplicateOf).toBe(shown);
    const viaHidden = await call<any>("update_planned_workout", { id: ride.id, completedActivityId: hidden });
    expect(viaHidden.workout.status).toBe("completed");
    expect((await call<any>("get_planned_workout", { id: ride.id })).completed).toMatchObject({ activityId: shown, matchedBy: "manual" });
    await client.close();
  });

  it("moves a match to the copy that is shown after the source ranking changes", async () => {
    const { userId, call, client } = await assistant("rank-rematch@example.com");
    const fromGarmin = await deliver(userId, "garmin", recorded("g-3", day(-1), "08:00", "cycling", "generic"));
    const fromIntervals = await deliver(userId, "intervals_icu", recorded("i-3", day(-1), "08:00", "cycling", "generic"));
    const made = await call<any>("plan_workouts", { allowProtectedDays: true, workouts: [{ date: day(-1), sport: "cycling", name: "Ride", durationS: 3600 }] });
    const id = made.created[0].id;
    expect((await call<any>("get_planned_workout", { id })).completed.activityId).toBe(fromGarmin);

    await call("set_source_priority", { order: ["intervals_icu", "garmin"] });
    expect((await call<any>("get_planned_workout", { id })).completed).toMatchObject({ activityId: fromIntervals, matchedBy: "auto" });
    await client.close();
  });

  it("leaves what is unknown out of compliance instead of counting it as zero", async () => {
    const { call, client } = await assistant("compliance-unknown@example.com");
    await call("log_activity", { sport: "running", startAt: `${day(-3)}T07:00`, durationS: 3600, trainingStress: 50 });
    await call("log_activity", { sport: "swimming", startAt: `${day(-4)}T07:00`, durationS: 3600, trainingStress: 100 });
    // The run has planned figures; the swim was planned without any.
    await call("plan_workouts", { allowProtectedDays: true, workouts: [{ date: day(-3), sport: "running", name: "Run", durationS: 3600, load: 50 }, { date: day(-4), sport: "swimming", name: "Swim" }] });
    const { totals, weeks } = await call<any>("get_plan_compliance", {});
    expect(totals).toMatchObject({ completed: 2, plannedDurationS: 3600, doneDurationS: 7200, durationPct: 100, plannedLoad: 50, doneLoad: 150, loadPct: 100 });
    // Nothing was planned or measured as a distance: unknown, not zero.
    expect(totals).toMatchObject({ plannedDistanceM: null, doneDistanceM: null, distancePct: null });
    expect(weeks.reduce((sum: number, week: any) => sum + (week.plannedLoad ?? 0), 0)).toBe(50);

    // A week whose only workout has no planned figures shows null, and a missed workout counts as nothing done.
    await call("plan_workouts", { allowProtectedDays: true, workouts: [{ date: day(-40), sport: "rowing", name: "Row" }, { date: day(-60), sport: "cycling", name: "Ride", durationS: 1800, load: 30 }] });
    const old = await call<any>("get_plan_compliance", { from: day(-41), to: day(-39) });
    expect(old.totals).toMatchObject({ missed: 1, plannedLoad: null, plannedDurationS: null, doneLoad: 0, loadPct: null });
    expect(old.weeks).toMatchObject([{ plannedLoad: null, plannedDurationS: null }]);
    expect((await call<any>("get_plan_compliance", { from: day(-61), to: day(-59) })).totals).toMatchObject({ missed: 1, plannedLoad: 30, doneLoad: 0, loadPct: 0, durationPct: 0 });
    await client.close();
  });

  it("shows a past, unmatched planned workout as missed before the hourly job has run", async () => {
    const { userId, call, client } = await assistant("missed-on-read@example.com");
    const plan = await call<any>("save_plan", { name: "Block", startDate: day(-10), endDate: day(10) });
    const made = await call<any>("plan_workouts", { planId: plan.plan.id, workouts: [{ date: day(0), sport: "cycling", name: "Ride", durationS: 3600 }] });
    const id = made.created[0].id;
    // The day passes without anything touching the row.
    await t.db.update(plannedWorkouts).set({ scheduledDate: day(-1) }).where(eq(plannedWorkouts.id, id));
    const stored = async () => (await t.db.select().from(plannedWorkouts).where(eq(plannedWorkouts.id, id)))[0]!.status;
    expect(await stored()).toBe("planned");

    const compliance = await call<any>("get_plan_compliance", {});
    expect(compliance.totals).toMatchObject({ missed: 1, upcoming: 0, completedPct: 0 });
    expect(compliance.notDone).toMatchObject([{ id, status: "missed" }]);
    expect((await call<any>("list_planned_workouts", { from: day(-1), to: day(-1) })).workouts).toMatchObject([{ id, status: "missed" }]);
    expect((await call<any>("list_plans")).plans[0].workouts).toEqual({ planned: 0, completed: 0, skipped: 0, missed: 1 });
    const checkIn = await call<any>("check_in", { peek: true, since: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    expect(checkIn.plannedVsDone.summary).toMatchObject({ missed: 1, upcoming: 0 });

    // The hourly job still settles the stored status.
    await markMissedPlanned(t.db);
    expect(await stored()).toBe("missed");
    void userId;
    await client.close();
  });
});

describe("periodic work", () => {
  it("settles every user's past planned workouts even when one user fails", async () => {
    const users = [await assistant("hourly-a@example.com"), await assistant("hourly-b@example.com")];
    const ids: string[] = [];
    for (const user of users) {
      const made = await user.call<any>("plan_workouts", { workouts: [{ date: day(0), sport: "running", name: "Run" }] });
      ids.push(made.created[0].id);
      await t.db.update(plannedWorkouts).set({ scheduledDate: day(-1) }).where(eq(plannedWorkouts.id, made.created[0].id));
      await user.client.close();
    }
    // Whoever of the two comes first fails; the other must still be settled.
    let failed: string | null = null;
    const settle: typeof rematchPlanned = async (db, userId, around) => {
      if (users.some((user) => user.userId === userId) && failed === null) {
        failed = userId;
        throw new Error("this user's data cannot be settled");
      }
      return rematchPlanned(db, userId, around);
    };
    await expect(markMissedPlanned(t.db, settle)).rejects.toThrow(/failed for 1 of/);
    const statuses = await Promise.all(ids.map(async (id) => (await t.db.select().from(plannedWorkouts).where(eq(plannedWorkouts.id, id)))[0]!.status));
    expect([...statuses].sort()).toEqual(["missed", "planned"]);
    expect(statuses[users.findIndex((user) => user.userId === failed)]).toBe("planned");
  });

  it("runs every hourly step although an earlier one throws, and reports the failure", async () => {
    const ran: string[] = [];
    const steps: Parameters<typeof runSteps>[0] = [
      ["first", async () => void ran.push("first")],
      ["broken", async () => Promise.reject(new Error("boom"))],
      ["last", async () => void ran.push("last")],
    ];
    const log = console.error;
    console.error = () => {};
    try {
      await expect(runSteps(steps)).rejects.toThrow(/1 of 3 periodic steps failed/);
    } finally {
      console.error = log;
    }
    expect(ran).toEqual(["first", "last"]);
  });

  it("limits how many runs hold a lock at once and lets the rest wait in order", async () => {
    const limited = createLimiter(2);
    let active = 0;
    let most = 0;
    const order: number[] = [];
    const run = (index: number) =>
      limited(async () => {
        most = Math.max(most, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(index);
        active--;
        if (index === 1) throw new Error("one run fails");
      });
    const results = await Promise.allSettled([0, 1, 2, 3, 4, 5].map(run));
    expect(most).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
  });
});
