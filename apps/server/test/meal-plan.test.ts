/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */
import { HEADLINE_KEYS, type NutrientValues } from "@supabody/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { plannedMeals } from "../src/db/schema/index.js";
import { putSavedMeal } from "../src/ingest/nutrition.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { runHousekeeping } from "../src/jobs/housekeeping.js";
import type { NutritionDay } from "../src/read/nutrition.js";
import { judgeDay, projectDay } from "../src/read/nutrition-progress.js";
import { startTestApp } from "./harness.js";

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ZONE = "Europe/Helsinki";
const today = localDateInZone(new Date(), ZONE);
const day = (n: number) => addDays(today, n);
async function assistant(email: string, consents: string[] = ["nutrition", "body", "activity", "assistant_access"], scopes?: string[]) {
  const user = await t.createUser(email, consents as never);
  await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: ZONE }) });
  return { ...user, ...(await t.connectAssistant(user.api, scopes)) };
}

const macros = (energyKcal: number, proteinG = 0, carbsG = 0, fatG = 0) => ({ energyKcal, proteinG, carbsG, fatG });
const blank = Object.fromEntries(HEADLINE_KEYS.map((key) => [key, null])) as NutrientValues;
const n = (values: Partial<NutrientValues>): NutrientValues => ({ ...blank, ...values });

describe("projectDay", () => {
  const logged = (totals: Partial<NutrientValues>, incomplete: NutritionDay["incomplete"] = []): NutritionDay => ({ date: today, meals: 1, waterMl: 500, goals: null, totals: n(totals), incomplete });
  it("adds logged and planned totals without treating a missing figure as zero", () => {
    const day = projectDay(logged({ energyKcal: 500, fibreG: 10 }), { meals: 2, totals: n({ energyKcal: 700, sugarG: 20, caffeineMg: 80 }), incomplete: ["sugarG"] }, today, null);
    expect(day.meals).toBe(3);
    expect(day.waterMl).toBe(500);
    expect(day.totals).toMatchObject({ energyKcal: 1200, fibreG: 10, sugarG: 20, caffeineMg: 80, proteinG: null });
    // Fibre is known on one side only: a lower bound. Caffeine is sparse: never an undercount.
    expect(day.incomplete).toEqual(["fibreG", "sugarG"]);
  });
  it("is the planned day alone when nothing is logged, and judges it against the goals", () => {
    const day = projectDay(null, { meals: 1, totals: n(macros(1800, 90, 200, 60)), incomplete: [] }, today, null);
    expect(day).toMatchObject({ meals: 1, waterMl: null, incomplete: [] });
    const goals = { effectiveFrom: today, ...Object.fromEntries(["energyKcal", "proteinG"].map((key) => [key, key === "energyKcal" ? 2000 : 100])) } as any;
    expect(judgeDay(day, goals, { alcohol: false })).toEqual([
      expect.objectContaining({ key: "energyKcal", actual: 1800, status: "under" }),
      expect.objectContaining({ key: "proteinG", actual: 90, status: "to_go", remaining: 10 }),
    ]);
  });
});

describe("planning meals", () => {
  it("plans meals from items, totals and a saved meal, and keeps them out of every total until confirmed", async () => {
    const { call, userId } = await assistant("plan@example.com");
    await call("set_nutrition_goals", { effectiveFrom: day(-30), energyKcal: 2000, proteinG: 100 });
    await call("log_meal", { at: `${today}T00:00`, mealType: "breakfast", items: [{ name: "Porridge", ...macros(500, 20, 80, 10) }] });
    const saved = await putSavedMeal(t.db, userId, {
      name: "Chicken salad", mealType: "lunch", note: null, itemised: true,
      items: [
        { name: "Chicken", quantity: 150, unit: "g", foodSource: null, foodId: null, barcode: null, nutrients: n(macros(240, 45, 0, 6)), otherNutrients: {} },
        { name: "Dressing", quantity: 30, unit: "g", foodSource: null, foodId: null, barcode: null, nutrients: n(macros(120, 0, 2, 12)), otherNutrients: {} },
      ],
    });

    const planned = await call<any>("plan_meal", {
      meals: [
        { plannedFor: `${today}T23:30`, mealType: "dinner", name: "Pasta", items: [{ name: "Pasta", quantity: 100, unit: "g", ...macros(700, 25, 130, 5) }] },
        { plannedFor: day(1), name: "Snack", totals: macros(200, 10, 20, 5) },
        { plannedFor: `${day(1)}T12:00`, savedMealId: saved, servings: 2, leaveOut: ["Dressing"] },
      ],
    });
    expect(planned.saved).toBe(true);
    expect(planned.plannedIds).toHaveLength(3);
    expect(planned.days.map((d: any) => d.date)).toEqual([today, day(1)]);
    const [first, second] = planned.days;
    expect(first.meals[0]).toMatchObject({ date: today, localTime: "23:30", mealType: "dinner", name: "Pasta", state: "planned", totals: { energyKcal: 700 } });
    expect(first.projection).toMatchObject({ meals: 2, totals: { energyKcal: 1200 }, goals: { energyKcal: { goal: 2000, actual: 1200, status: "under" }, proteinG: { actual: 45 } } });
    // A date alone is sometime that day and sorts after timed plans; a saved meal keeps its name and type.
    expect(second.meals.map((m: any) => [m.name, m.localTime ?? null, m.mealType])).toEqual([["Chicken salad", "12:00", "lunch"], ["Snack", null, "other"]]);
    expect(second.meals[0]).toMatchObject({ totals: { energyKcal: 480, proteinG: 90 }, items: [{ name: "Chicken", quantity: 300, unit: "g" }] });
    expect(second.meals[1]).toMatchObject({ totalsOnly: true });
    expect(second.projection).toMatchObject({ meals: 2, totals: { energyKcal: 680 } });

    // Nothing planned counts anywhere yet.
    expect((await call<any>("get_nutrition_summary", { from: today, to: today })).days).toEqual([expect.objectContaining({ date: today, meals: 1, totals: expect.objectContaining({ energyKcal: 500 }) })]);
    expect((await call<any>("list_meals", { from: today, to: today })).meals).toHaveLength(1);
    expect((await call<any>("get_goal_progress", { date: today })).progress.energyKcal.actual).toBe(500);
    expect(await call<any>("search_meals", { queries: ["pasta"] })).toMatchObject({ mealsFound: 0 });

    const plan = await call<any>("get_meal_plan", {});
    expect(plan).toMatchObject({ today, from: today, to: day(6) });
    expect(plan.days.map((d: any) => d.meals.length)).toEqual([1, 2]);
  });

  it("plans all of a batch or nothing, within the window, and once per key", async () => {
    const { call } = await assistant("plan-rules@example.com");
    await expect(
      call("plan_meal", { meals: [{ plannedFor: day(1), name: "Fine", totals: macros(100) }, { plannedFor: day(1), name: "Odd", items: [{ name: "x", ...macros(100), sugarG: 5 }] }] }),
    ).rejects.toThrow(/^Meal 2: .*Nothing was planned\./s);
    expect((await call<any>("get_meal_plan", {})).days).toEqual([]);
    await expect(call("plan_meal", { meals: [{ plannedFor: day(-1), name: "Late", totals: macros(100) }] })).rejects.toThrow(/before today .*log_meal/);
    await expect(call("plan_meal", { meals: [{ plannedFor: day(93), name: "Far", totals: macros(100) }] })).rejects.toThrow(/more than 92 days ahead/);
    await expect(call("plan_meal", { meals: [{ plannedFor: day(1), totals: macros(100) }] })).rejects.toThrow(/name/);
    await expect(call("plan_meal", { meals: [{ plannedFor: "next tuesday", name: "x", totals: macros(100) }] })).rejects.toThrow(/not a time I can read/);
    await expect(call("plan_meal", { meals: [{ plannedFor: day(1), name: "x", totals: macros(100), servings: 2 }] })).rejects.toThrow(/logging or planning a saved meal/);

    const args = { meals: [{ plannedFor: day(92), name: "Far but fine", totals: macros(100) }], idempotencyKey: "plan-once" };
    const once = await call<any>("plan_meal", args);
    const again = await call<any>("plan_meal", args);
    expect(again).toMatchObject({ deduplicated: true });
    expect(again.days[0].meals.map((m: any) => m.id)).toEqual(once.plannedIds);
  });
});

describe("confirming", () => {
  it("logs a confirmed plan exactly as log_meal logs the same meal", async () => {
    const { call } = await assistant("confirm@example.com");
    const items = [
      { name: "Yoghurt", quantity: 200, unit: "g", ...macros(150, 10, 12, 6), fibreG: 0, sugarG: 10, addedSugarG: 0, source: "label" as const },
      { name: "Granola", quantity: 40, unit: "g", ...macros(180, 4, 25, 7), fibreG: 3, sugarG: 8, addedSugarG: 6 },
    ];
    const logged = await call<any>("log_meal", { at: `${day(-1)}T08:00`, mealType: "breakfast", name: "Yoghurt bowl", note: "At home", items });
    const planned = await call<any>("plan_meal", { meals: [{ plannedFor: day(3), mealType: "breakfast", name: "Yoghurt bowl", note: "At home", items }] });
    const confirmed = await call<any>("confirm_planned_meal", { id: planned.plannedIds[0], at: `${day(-1)}T08:00` });
    const strip = (meal: any) => ({ ...meal, id: undefined, items: meal.items.map((item: any) => ({ ...item, id: undefined })) });
    expect(strip(confirmed.meal)).toEqual(strip(logged.meal));
    expect(confirmed.daySoFar).toMatchObject({ date: day(-1), meals: 2, totals: { energyKcal: 660 } });

    await expect(call("confirm_planned_meal", { id: planned.plannedIds[0] })).rejects.toThrow(new RegExp(`already logged \\(meal ${confirmed.meal.id}\\)`));
    await expect(call("update_planned_meal", { id: planned.plannedIds[0], name: "x" })).rejects.toThrow(/update_meal/);
    const plan = await call<any>("get_meal_plan", { from: day(3), to: day(3) });
    expect(plan.days[0].meals[0]).toMatchObject({ state: "logged", loggedMealId: confirmed.meal.id });
    // A logged plan is not counted twice in the projection.
    expect(plan.days[0].projection).toMatchObject({ meals: 0 });
  });

  it("takes the planned time once it has passed, noon for a past day without one, and now for a plan ahead", async () => {
    const { call, userId } = await assistant("confirm-time@example.com");
    const planned = await call<any>("plan_meal", {
      meals: [{ plannedFor: `${today}T00:00`, name: "Early", totals: macros(100) }, { plannedFor: day(2), name: "Ahead", totals: macros(100) }, { plannedFor: day(2), name: "Missed", totals: macros(100) }],
    });
    const [early, ahead, missed] = planned.plannedIds as string[];
    // A plan whose day has passed, never confirmed.
    await t.db.update(plannedMeals).set({ plannedDate: day(-2) }).where(eq(plannedMeals.id, missed!));
    const plan = await call<any>("get_meal_plan", {});
    expect(plan.missed).toEqual([expect.objectContaining({ id: missed, date: day(-2), state: "missed" })]);

    expect((await call<any>("confirm_planned_meal", { id: early })).meal).toMatchObject({ date: today, localTime: `${today}T00:00` });
    expect((await call<any>("confirm_planned_meal", { id: missed })).meal).toMatchObject({ date: day(-2), localTime: `${day(-2)}T12:00` });
    const now = (await call<any>("confirm_planned_meal", { id: ahead, idempotencyKey: "confirm-ahead" })).meal;
    expect(now.date).toBe(today);
    const clock = (await call<any>("get_current_time", {})).localDateTime.slice(0, 16);
    expect(Math.abs(Date.parse(`${now.localTime}Z`) - Date.parse(`${clock}Z`))).toBeLessThan(5 * 60_000);
    // The same confirm again with its key is a no-op.
    expect(await call<any>("confirm_planned_meal", { id: ahead, idempotencyKey: "confirm-ahead" })).toMatchObject({ deduplicated: true, meal: { id: now.id } });
    const [row] = await t.db.select().from(plannedMeals).where(eq(plannedMeals.id, ahead!));
    expect(row).toMatchObject({ userId, status: "logged", loggedEventId: now.id });
    await expect(call("confirm_planned_meal", { id: ahead, at: `${day(1)}T08:00` })).rejects.toThrow(/already logged/);
  });
});

describe("changing, deleting and undoing", () => {
  it("changes only the time, type, name and note, and undoes each change", async () => {
    const { call } = await assistant("plan-edit@example.com");
    const planned = await call<any>("plan_meal", { meals: [{ plannedFor: `${day(1)}T18:00`, name: "Soup", note: "Leftovers", items: [{ name: "Soup", ...macros(300, 10, 30, 10) }] }] });
    const id = planned.plannedIds[0];
    await expect(call("update_planned_meal", { id })).rejects.toThrow(/Nothing to change/);
    const moved = await call<any>("update_planned_meal", { id, plannedFor: day(2), mealType: "supper", note: null });
    expect(moved.planned).toMatchObject({ id, date: day(2), mealType: "supper", name: "Soup", totals: { energyKcal: 300 } });
    expect(moved.planned.localTime).toBeUndefined();
    expect(moved.planned.note).toBeUndefined();
    await call("undo_change", { changeId: moved.changeId });
    expect((await call<any>("get_meal_plan", { from: day(1), to: day(1) })).days[0].meals[0]).toMatchObject({ id, localTime: "18:00", mealType: "other", note: "Leftovers" });

    const deleted = await call<any>("delete_planned_meal", { ids: [id, "00000000-0000-4000-8000-000000000000"] });
    expect(deleted).toMatchObject({ deleted: 1, notFound: ["00000000-0000-4000-8000-000000000000"] });
    expect((await call<any>("get_meal_plan", {})).days).toEqual([]);
    await call("undo_change", { changeId: deleted.changeId });
    expect((await call<any>("get_meal_plan", {})).days[0].meals[0]).toMatchObject({ id, name: "Soup", note: "Leftovers" });

    await call("undo_change", { changeId: planned.changeId });
    expect((await call<any>("get_meal_plan", {})).days).toEqual([]);
  });

  it("undoes a confirm by taking the meal away again, unless the meal was changed since", async () => {
    const { call } = await assistant("plan-undo@example.com");
    const planned = await call<any>("plan_meal", { meals: [{ plannedFor: today, name: "Toast", totals: macros(250) }, { plannedFor: today, name: "Tea", totals: macros(5) }] });
    const [toast, tea] = planned.plannedIds as string[];

    const confirmed = await call<any>("confirm_planned_meal", { id: toast });
    await call("undo_change", { changeId: confirmed.changeId });
    expect((await call<any>("list_meals", { from: today, to: today })).meals).toEqual([]);
    expect((await call<any>("get_meal_plan", {})).days[0].meals.find((m: any) => m.id === toast)).toMatchObject({ state: "planned" });

    const again = await call<any>("confirm_planned_meal", { id: tea });
    const edited = await call<any>("update_meal", { id: again.meal.id, name: "Green tea" });
    await expect(call("undo_change", { changeId: again.changeId })).rejects.toThrow(new RegExp(`changed since \\(change ${edited.changeId}\\)`));
    // Undoing the plan batch leaves the logged one (and its meal) alone.
    await call("undo_change", { changeId: planned.changeId });
    const left = await call<any>("get_meal_plan", {});
    expect(left.days[0].meals.map((m: any) => m.id)).toEqual([tea]);
    expect((await call<any>("list_meals", { from: today, to: today })).meals).toHaveLength(1);
  });
});

describe("old plans, consent and permissions", () => {
  it("removes plans a week past their date", async () => {
    const { call, userId } = await assistant("plan-old@example.com");
    const planned = await call<any>("plan_meal", { meals: [{ plannedFor: today, name: "Old", totals: macros(100) }, { plannedFor: today, name: "Recent", totals: macros(100) }] });
    await t.db.update(plannedMeals).set({ plannedDate: day(-9) }).where(eq(plannedMeals.id, planned.plannedIds[0]));
    await t.db.update(plannedMeals).set({ plannedDate: day(-6) }).where(eq(plannedMeals.id, planned.plannedIds[1]));
    await runHousekeeping(t.db, { rawPayloadRetentionDays: null });
    const rows = await t.db.select({ id: plannedMeals.id }).from(plannedMeals).where(eq(plannedMeals.userId, userId));
    expect(rows.map((row) => row.id)).toEqual([planned.plannedIds[1]]);
  });

  it("plans nothing without the nutrition consent or on a read-only connection", async () => {
    const meal = { meals: [{ plannedFor: day(1), name: "x", totals: macros(100) }] };
    const noConsent = await assistant("plan-consent@example.com", ["assistant_access"]);
    await expect(noConsent.call("plan_meal", meal)).rejects.toThrow(/has not allowed Supabody to store "Nutrition"/);
    const readOnly = await assistant("plan-ro@example.com", undefined, ["data:read", "offline_access"]);
    await expect(readOnly.call("plan_meal", meal)).rejects.toThrow(/read-only/);
    expect(await readOnly.call<any>("get_meal_plan", {})).toMatchObject({ days: [] });
  });

  it("never shows or changes another user's plans", async () => {
    const owner = await assistant("plan-owner@example.com");
    const other = await assistant("plan-other@example.com");
    const { plannedIds } = await owner.call<any>("plan_meal", { meals: [{ plannedFor: day(1), name: "Mine", totals: macros(100) }] });
    expect((await other.call<any>("get_meal_plan", {})).days).toEqual([]);
    await expect(other.call("confirm_planned_meal", { id: plannedIds[0] })).rejects.toThrow(/No planned meal/);
    await expect(other.call("update_planned_meal", { id: plannedIds[0], name: "Theirs" })).rejects.toThrow(/No planned meal/);
    await expect(other.call("delete_planned_meal", { ids: plannedIds })).rejects.toThrow(/None of these ids/);
  });
});

describe("the read-only web route", () => {
  it("serves planned meals with projections, bounds the range, hides alcohol and writes nothing", async () => {
    expect((await t.app.request("/api/data/nutrition/planned")).status).toBe(401);
    const { api, call } = await assistant("plan-web@example.com");
    await call("set_nutrition_goals", { effectiveFrom: day(-1), energyKcal: 2000, alcoholG: 20 });
    const { plannedIds } = await call<any>("plan_meal", { meals: [{ plannedFor: `${day(1)}T19:00`, mealType: "dinner", name: "Dinner and wine", items: [{ name: "Fish", quantity: 200, unit: "g", ...macros(400, 40, 0, 20) }, { name: "Wine", ...macros(120), alcoholG: 14 }] }] });

    const plan = (await (await api("/api/data/nutrition/planned")).json()) as any;
    expect(plan).toMatchObject({ from: today, to: day(6), today, alcohol: { tracking: false }, missed: [] });
    expect(plan.days).toHaveLength(1);
    expect(plan.days[0].meals[0]).toMatchObject({ id: plannedIds[0], date: day(1), time: "19:00", mealType: "dinner", state: "planned", totals: { energyKcal: 520, alcoholG: null }, items: [{ name: "Fish", quantity: 200, unit: "g" }, { name: "Wine" }] });
    expect(plan.days[0].projection).toMatchObject({ meals: 1, totals: { energyKcal: 520, alcoholG: null }, goals: { alcoholG: null } });
    expect(plan.days[0].projection.lines.map((line: any) => line.key)).toEqual(["energyKcal"]);

    expect((await api(`/api/data/nutrition/planned?from=${today}&to=${day(31)}`)).status).toBe(400);
    expect((await api(`/api/data/nutrition/planned?from=${day(2)}&to=${day(1)}`)).status).toBe(400);
    expect((await api("/api/data/nutrition/planned?from=soon")).status).toBe(400);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect((await api("/api/data/nutrition/planned", { method, body: "{}" })).status, method).toBe(404);
  });
});
