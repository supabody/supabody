/* eslint-disable @typescript-eslint/no-explicit-any -- route results are checked field by field */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { startTestApp } from "./harness.js";

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ZONE = "Europe/Helsinki";
const today = localDateInZone(new Date(), ZONE);
const ago = (days: number) => addDays(today, -days);
const macros = (energyKcal: number, proteinG = 0, carbsG = 0, fatG = 0) => ({ energyKcal, proteinG, carbsG, fatG });

async function assistant(email: string) {
  const user = await t.createUser(email, ["nutrition", "body", "activity", "health_metrics", "assistant_access"]);
  await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: ZONE }) });
  return { ...user, ...(await t.connectAssistant(user.api)) };
}
const json = async (response: Response) => (await response.json()) as any;

const ROUTES = [
  `/api/data/nutrition/history/calendar?from=${ago(6)}&to=${today}`,
  "/api/data/nutrition/history/search?q=porridge",
  "/api/data/nutrition/history/library",
  "/api/data/body/history/tape",
  "/api/data/body/history/weights",
  "/api/data/body/history/active-energy",
];

describe("history and body routes: access", () => {
  it("need a signed-in user and accept only GET", async () => {
    const { api } = await t.createUser("history-access@example.com");
    for (const route of ROUTES) {
      expect((await t.app.request(route)).status, route).toBe(401);
      expect((await api(route)).status, route).toBe(200);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const response = await api(route, { method, body: JSON.stringify({}) });
        expect(response.status, `${method} ${route}`).toBe(404);
      }
    }
  });

  it("answer an account with nothing recorded with empty lists, never zeros", async () => {
    const { api } = await t.createUser("history-empty@example.com");
    const calendar = await json(await api(`/api/data/nutrition/history/calendar?from=${ago(1)}&to=${today}`));
    expect(calendar.days).toEqual([
      { date: ago(1), meals: 0, energyKcal: null, energyIncomplete: false, waterMl: null, energyGoal: null, goals: null },
      { date: today, meals: 0, energyKcal: null, energyIncomplete: false, waterMl: null, energyGoal: null, goals: null },
    ]);
    expect(await json(await api("/api/data/nutrition/history/search?q=anything"))).toMatchObject({ meals: [], variations: [], savedMeals: [], foods: [], truncated: false });
    expect(await json(await api("/api/data/nutrition/history/library"))).toEqual({ alcoholTracking: false, savedMeals: [], foods: [] });
    expect(await json(await api("/api/data/body/history/tape"))).toMatchObject({ sites: [], unit: "cm", preferredUnit: "cm" });
    expect(await json(await api("/api/data/body/history/weights"))).toMatchObject({ readings: [], truncated: false, preferredUnit: "kg" });
    expect(await json(await api("/api/data/body/history/active-energy"))).toMatchObject({ days: [], activityCredit: { percent: 100, since: null } });
  });
});

describe("nutrition history routes", () => {
  let user: Awaited<ReturnType<typeof assistant>>;
  let other: Awaited<ReturnType<typeof assistant>>;
  beforeAll(async () => {
    user = await assistant("history@example.com");
    other = await assistant("history-other@example.com");
    const { call } = user;
    await call("set_nutrition_goals", { effectiveFrom: ago(40), energyKcal: 2200, proteinG: 100, waterMl: 2000, sodiumMg: 2000, alcoholG: 0 });
    // Three days ago: within the energy budget, protein reached, sodium not recorded, no water.
    await call("log_meal", { at: `${ago(3)}T12:30`, name: "Lunch bowl", mealType: "lunch", totals: macros(2000, 110, 250, 70) });
    // Two days ago: over the budget, with a beer, water reached.
    await call("log_meal", {
      at: `${ago(2)}T19:30`,
      name: "Pizza evening",
      mealType: "dinner",
      items: [
        { name: "Pizza margherita", quantity: 350, unit: "g", ...macros(2300, 60, 250, 90), sodiumMg: 1800, sugarG: 8, addedSugarG: 2 },
        { name: "Beer", quantity: 500, unit: "ml", ...macros(210, 2, 18, 0), sodiumMg: 10, sugarG: 0, addedSugarG: 0, alcoholG: 20 },
      ],
    });
    await call("log_water", { volumeMl: 2500, at: `${ago(2)}T15:00` });
    // Yesterday: water only.
    await call("log_water", { volumeMl: 500, at: `${ago(1)}T10:00` });
    // Late in the evening, local time: still that local day, though already the next day in UTC in summer.
    await call("log_meal", { at: `${ago(5)}T23:30`, name: "Late porridge", mealType: "supper", note: "with oat milk", totals: macros(350, 10, 55, 8) });
    await call("log_meal", { at: `${ago(8)}T08:00`, name: "Late porridge", mealType: "breakfast", totals: macros(330, 10, 50, 8) });
    await call("save_meal", {
      name: "Usual porridge",
      mealType: "breakfast",
      items: [
        { name: "Rolled oats", quantity: 60, unit: "g", ...macros(228, 8, 38, 4) },
        { name: "Stout reduction", quantity: 30, unit: "ml", ...macros(40, 0, 4, 0), alcoholG: 2 },
      ],
    });
    await call("save_meal", { name: "Canteen lunch", totals: macros(700, 35, 80, 25) });
    await call("save_custom_food", { name: "Home granola", brand: "Porridge Co", servingQuantity: 45, servingUnit: "g", ...macros(200, 5, 28, 8), alcoholG: 1 });

    await other.call("log_meal", { at: `${ago(2)}T12:00`, name: "Secret porridge", totals: macros(999, 9, 9, 9) });
    await other.call("save_meal", { name: "Other porridge", totals: macros(111, 1, 1, 1) });
    await other.call("save_custom_food", { name: "Other porridge mix", servingQuantity: 100, servingUnit: "g", ...macros(380, 12, 60, 7) });
  });
  afterAll(async () => {
    await user.client.close();
    await other.client.close();
  });

  const calendar = async (from: string, to: string, api = user.api) => api(`/api/data/nutrition/history/calendar?from=${from}&to=${to}`);

  it("calendar: one entry per local day, with meals, energy and goal counts", async () => {
    const body = await json(await calendar(ago(5), addDays(today, 1)));
    expect(body).toMatchObject({ from: ago(5), to: addDays(today, 1), today });
    expect(body.days.map((day: any) => day.date)).toEqual([ago(5), ago(4), ago(3), ago(2), ago(1), today, addDays(today, 1)]);
    const day = (date: string) => body.days.find((entry: any) => entry.date === date);

    // 23:30 local time belongs to that local day.
    expect(day(ago(5))).toMatchObject({ meals: 1, energyKcal: 350 });
    // Nothing logged: no zeros, and nothing to judge.
    expect(day(ago(4))).toEqual({ date: ago(4), meals: 0, energyKcal: null, energyIncomplete: false, waterMl: null, energyGoal: null, goals: null });
    // Energy within the budget and protein reached; water and sodium were not recorded. Alcohol tracking is off, so its limit is not counted.
    expect(day(ago(3))).toMatchObject({ meals: 1, energyKcal: 2000, waterMl: null, energyGoal: { kcal: 2200, status: "under" }, goals: { set: 4, met: 2, notMet: 0, notJudged: 2 } });
    // Over the budget, protein short, sodium within its limit, water reached.
    expect(day(ago(2))).toMatchObject({ meals: 1, energyKcal: 2510, waterMl: 2500, energyGoal: { kcal: 2200, status: "over" }, goals: { set: 4, met: 2, notMet: 2, notJudged: 0 } });
    // Water only: no meals, no energy figure, and energy is not judged against the goal.
    expect(day(ago(1))).toMatchObject({ meals: 0, energyKcal: null, waterMl: 500, energyGoal: null });
    expect(day(ago(1)).goals).toMatchObject({ set: 4, notMet: 1 });
    // The future is listed empty.
    expect(day(addDays(today, 1))).toMatchObject({ meals: 0, energyKcal: null, goals: null });
  });

  it("calendar: the alcohol limit counts only while alcohol tracking is on", async () => {
    await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ alcoholTracking: true }) });
    const on = await json(await calendar(ago(2), ago(2)));
    expect(on.days[0].goals).toEqual({ set: 5, met: 2, notMet: 3, notJudged: 0 });
    await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ alcoholTracking: false }) });
    expect((await json(await calendar(ago(2), ago(2)))).days[0].goals.set).toBe(4);
  });

  it("calendar: validates the range and never shows another user's days", async () => {
    for (const query of ["", `from=${ago(3)}`, "from=2026-02-30&to=2026-03-01", `from=${today}&to=${ago(1)}`, "from=nov&to=2026-11-01", "from=2026-01-01&to=2026-02-12"]) {
      const response = await user.api(`/api/data/nutrition/history/calendar?${query}`);
      expect(response.status, query).toBe(400);
      expect((await json(response)).error).toBe("invalid_query");
    }
    // Exactly 42 days is allowed.
    expect((await user.api("/api/data/nutrition/history/calendar?from=2026-01-01&to=2026-02-11")).status).toBe(200);
    const theirs = await json(await calendar(ago(3), ago(2), other.api));
    expect(theirs.days.map((day: any) => [day.meals, day.energyKcal])).toEqual([[0, null], [1, 999]]);
  });

  const search = async (query: string, api = user.api) => api(`/api/data/nutrition/history/search?${query}`);

  it("search: past meals newest first, grouped variations, saved meals and own foods", async () => {
    const body = await json(await search("q=%20Porridge%20"));
    expect(body).toMatchObject({ query: "Porridge", days: 365, today, truncated: false });
    expect(body.meals).toEqual([
      { id: expect.any(String), date: ago(5), localTime: "23:30", label: "Late porridge", mealType: "supper", energyKcal: 350, proteinG: 10, carbsG: 55, fatG: 8, matchedItems: [] },
      { id: expect.any(String), date: ago(8), localTime: "08:00", label: "Late porridge", mealType: "breakfast", energyKcal: 330, proteinG: 10, carbsG: 50, fatG: 8, matchedItems: [] },
    ]);
    expect(body.variations).toEqual([{ label: "Late porridge", count: 2, lastDate: ago(5), typicalEnergyKcal: 340 }]);
    expect(body.savedMeals.map((meal: any) => meal.name)).toEqual(["Usual porridge"]);
    // A food is found by its brand as well as its name.
    expect(body.foods.map((food: any) => food.name)).toEqual(["Home granola"]);
    // Nothing of the other account.
    expect(JSON.stringify(body)).not.toMatch(/Secret|Other porridge/);

    // A word in an item's name finds the meal and says which item matched; a note matches too.
    const item = await json(await search("q=margherita"));
    expect(item.meals).toHaveLength(1);
    expect(item.meals[0]).toMatchObject({ label: "Pizza evening", date: ago(2), energyKcal: 2510, matchedItems: ["Pizza margherita"] });
    expect((await json(await search("q=oat%20milk"))).meals.map((meal: any) => meal.date)).toEqual([ago(5)]);
    // Wildcard characters are plain text.
    expect((await json(await search("q=%25%25"))).meals).toEqual([]);
  });

  it("search: bounds on the query, the period and the page size", async () => {
    for (const query of ["", "q=a", "q=%20a%20", `q=${"x".repeat(101)}`, "q=porridge&days=0", "q=porridge&days=3651", "q=porridge&days=abc", "q=porridge&limit=0", "q=porridge&limit=101", "q=porridge&limit=1.5"]) {
      const response = await search(query);
      expect(response.status, query).toBe(400);
      expect((await json(response)).error).toBe("invalid_query");
    }
    const one = await json(await search("q=porridge&limit=1"));
    expect(one.meals.map((meal: any) => meal.date)).toEqual([ago(5)]);
    expect(one.truncated).toBe(true);
    // A shorter period leaves the older meal out.
    expect((await json(await search("q=porridge&days=6"))).meals).toHaveLength(1);
    expect((await json(await search("q=porridge", other.api))).meals.map((meal: any) => meal.label)).toEqual(["Secret porridge"]);
  });

  it("library: saved meals with the portion of each item, own foods with their serving, alcohol only when tracked", async () => {
    const off = await json(await user.api("/api/data/nutrition/history/library"));
    expect(off.alcoholTracking).toBe(false);
    expect(off.savedMeals.map((meal: any) => meal.name)).toEqual(["Canteen lunch", "Usual porridge"]);
    const porridge = off.savedMeals[1];
    expect(porridge).toMatchObject({ mealType: "breakfast", itemised: true, perServing: { energyKcal: 268, proteinG: 8, carbsG: 42, fatG: 4, alcoholG: null } });
    expect(porridge.items).toEqual([
      { name: "Rolled oats", quantity: 60, unit: "g", energyKcal: 228, proteinG: 8, carbsG: 38, fatG: 4 },
      { name: "Stout reduction", quantity: 30, unit: "ml", energyKcal: 40, proteinG: 0, carbsG: 4, fatG: 0 },
    ]);
    // A meal saved as totals has no item list. A figure nobody gave stays null, not zero.
    expect(off.savedMeals[0]).toMatchObject({ itemised: false, items: [], perServing: { energyKcal: 700, fibreG: null } });
    expect(off.foods).toEqual([expect.objectContaining({ name: "Home granola", brand: "Porridge Co", servingQuantity: 45, servingUnit: "g" })]);
    expect(off.foods[0].nutrients).toMatchObject({ energyKcal: 200, alcoholG: null });
    expect(JSON.stringify(off)).not.toMatch(/Other porridge/);

    await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ alcoholTracking: true }) });
    const on = await json(await user.api("/api/data/nutrition/history/library"));
    expect(on.alcoholTracking).toBe(true);
    expect(on.savedMeals[1].perServing.alcoholG).toBe(2);
    expect(on.foods[0].nutrients.alcoholG).toBe(1);
    expect((await json(await search("q=porridge"))).savedMeals[0].perServing.alcoholG).toBe(2);
    await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ alcoholTracking: false }) });
    expect((await json(await search("q=porridge"))).savedMeals[0].perServing.alcoholG).toBeNull();

    const theirs = await json(await other.api("/api/data/nutrition/history/library"));
    expect(theirs.savedMeals.map((meal: any) => meal.name)).toEqual(["Other porridge"]);
    expect(theirs.foods.map((food: any) => food.name)).toEqual(["Other porridge mix"]);
  });
});

describe("body history routes", () => {
  let user: Awaited<ReturnType<typeof assistant>>;
  let other: Awaited<ReturnType<typeof assistant>>;
  beforeAll(async () => {
    user = await assistant("body-history@example.com");
    other = await assistant("body-history-other@example.com");
    const { call } = user;
    await call("log_measurement", { metric: "waist_circumference", value: 86, at: `${ago(40)}T07:00` });
    await call("log_measurement", { metric: "waist_circumference", value: 33, unit: "in", at: `${ago(10)}T07:00` });
    await call("log_measurement", { metric: "waist_circumference", value: 83.2, at: `${ago(1)}T07:00` });
    await call("log_measurement", { metric: "calf_circumference", value: 38, at: `${ago(10)}T07:00` });
    await call("log_measurement", { metric: "weight", value: 72.44, at: `${ago(3)}T07:00`, note: "after a run" });
    await call("log_measurement", { metric: "weight", value: 72.9, at: `${ago(3)}T21:00` });
    await call("log_measurement", { metric: "weight", value: 160, unit: "lb", at: `${ago(1)}T07:10` });
    await call("log_measurement", { metric: "weight", value: 74, at: `${ago(200)}T07:00` });
    await call("log_measurement", { metric: "active_energy", value: 400, at: `${ago(4)}T18:00` });
    await call("log_measurement", { metric: "active_energy", value: 300, at: `${ago(1)}T18:00` });
    await call("set_activity_credit", { percent: 50, effectiveFrom: ago(2) });

    await other.call("log_measurement", { metric: "hip_circumference", value: 101, at: `${ago(2)}T07:00` });
    await other.call("log_measurement", { metric: "weight", value: 99, at: `${ago(2)}T07:00` });
    await other.call("log_measurement", { metric: "active_energy", value: 777, at: `${ago(2)}T07:00` });
  });
  afterAll(async () => {
    await user.client.close();
    await other.client.close();
  });

  it("tape: each measured site over time in centimetres, with the unit to show", async () => {
    await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ lengthUnit: "in" }) });
    const body = await json(await user.api("/api/data/body/history/tape"));
    expect(body).toMatchObject({ from: ago(364), to: today, unit: "cm", preferredUnit: "in" });
    expect(body.sites).toEqual([
      { code: "waist_circumference", label: "Waist", entries: [{ date: ago(40), cm: 86 }, { date: ago(10), cm: 83.8 }, { date: ago(1), cm: 83.2 }] },
      { code: "calf_circumference", label: "Calf", entries: [{ date: ago(10), cm: 38 }] },
    ]);
    // A shorter window leaves earlier entries, and sites without one, out.
    const short = await json(await user.api("/api/data/body/history/tape?days=5"));
    expect(short.sites).toEqual([{ code: "waist_circumference", label: "Waist", entries: [{ date: ago(1), cm: 83.2 }] }]);
    expect((await json(await other.api("/api/data/body/history/tape"))).sites.map((site: any) => site.code)).toEqual(["hip_circumference"]);
    for (const query of ["days=0", "days=3661", "days=x", "days=1.5"]) expect((await user.api(`/api/data/body/history/tape?${query}`)).status, query).toBe(400);
  });

  it("weights: single readings, newest first, with their notes", async () => {
    await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ weightUnit: "lb" }) });
    const body = await json(await user.api("/api/data/body/history/weights"));
    expect(body).toMatchObject({ from: ago(89), to: today, unit: "kg", preferredUnit: "lb", truncated: false });
    expect(body.readings).toEqual([
      { date: ago(1), localTime: "07:10", kg: 72.58, note: null, source: "assistant" },
      { date: ago(3), localTime: "21:00", kg: 72.9, note: null, source: "assistant" },
      { date: ago(3), localTime: "07:00", kg: 72.44, note: "after a run", source: "assistant" },
    ]);
    expect((await json(await user.api("/api/data/body/history/weights?days=366"))).readings).toHaveLength(4);
    expect((await json(await other.api("/api/data/body/history/weights"))).readings.map((reading: any) => reading.kg)).toEqual([99]);
    for (const query of ["days=0", "days=367", "days=x"]) expect((await user.api(`/api/data/body/history/weights?${query}`)).status, query).toBe(400);
  });

  it("active energy: per day with the share counted, and the setting in force", async () => {
    const body = await json(await user.api("/api/data/body/history/active-energy"));
    expect(body).toMatchObject({ from: ago(29), to: today, activityCredit: { percent: 50, since: ago(2) } });
    expect(body.days).toEqual([
      { date: ago(4), burnedKcal: 400, countedKcal: 400, creditPercent: 100, source: "assistant" },
      { date: ago(1), burnedKcal: 300, countedKcal: 150, creditPercent: 50, source: "assistant" },
    ]);
    expect((await json(await user.api("/api/data/body/history/active-energy?days=3"))).days.map((day: any) => day.date)).toEqual([ago(1)]);
    const theirs = await json(await other.api("/api/data/body/history/active-energy"));
    expect(theirs.days.map((day: any) => day.burnedKcal)).toEqual([777]);
    expect(theirs.activityCredit).toEqual({ percent: 100, since: null });
    for (const query of ["days=0", "days=93", "days=x"]) expect((await user.api(`/api/data/body/history/active-energy?${query}`)).status, query).toBe(400);
  });
});

describe("an entry logged without a time", () => {
  it("is filed under the user's own clock and day, whatever the UTC date is", async () => {
    // Fourteen hours ahead of UTC: the wall clock never matches UTC's, and for most of the day neither does the date.
    const zone = "Pacific/Kiritimati";
    const user = await t.createUser("now-zone@example.com", ["nutrition", "body", "assistant_access"]);
    await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: zone }) });
    const { call, client } = await t.connectAssistant(user.api);
    const wall = (instant: Date) => new Date(instant.getTime() + 14 * 3600_000).toISOString().slice(0, 16);
    const before = new Date();
    const logged = await call<any>("log_meal", { totals: macros(500, 30, 50, 20) });
    expect([wall(before), wall(new Date())]).toContain(logged.meal.localTime);
    expect(logged.meal.date).toBe(logged.meal.localTime.slice(0, 10));
    await call("log_measurement", { metric: "weight", value: 70 });
    const local = localDateInZone(new Date(), zone);
    const weights = await json(await user.api("/api/data/body/history/weights?days=1"));
    expect(weights.readings.map((reading: any) => reading.date)).toEqual([local]);
    const calendar = await json(await user.api(`/api/data/nutrition/history/calendar?from=${local}&to=${local}`));
    expect(calendar.days[0]).toMatchObject({ meals: 1, energyKcal: 500 });
    await client.close();
  });
});
