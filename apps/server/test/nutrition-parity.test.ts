/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  DAILY_GOALS, HEADLINE_KEYS, type NutrientValues, alcoholDrinks, alcoholGrams, judgeGoal, mealNutrientSources,
} from "@supabody/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { putSavedMeal } from "../src/ingest/nutrition.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { portionSavedMeal } from "../src/mcp/tools/nutrition-shared.js";
import { mapOffProduct, mapUsdaFood } from "../src/nutrition/foods.js";
import { NutritionRuleError, checkMealItems, compactSources, labelGiven, labelsFromSavedMeal, relabel } from "../src/nutrition/meal-rules.js";
import type { Meal, NutritionDay } from "../src/read/nutrition.js";
import { averageNutrients, judgeDay } from "../src/read/nutrition-progress.js";
import { groupVariations, queryTokens } from "../src/read/nutrition-search.js";
import { targetWeightKg } from "../src/read/target-weight.js";
import { startTestApp } from "./harness.js";

const fixture = (name: string) => JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures/food", name), "utf8"));
const NUTELLA = "3017624010701";
const BANANA = "173944";
const MEDIUM = "1 medium (7\" to 7-7/8\" long)";

const requests: URL[] = [];
const keys: Array<string | null> = [];
const foodHttp: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  requests.push(url);
  keys.push(new Headers(init?.headers).get("x-api-key"));
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  if (url.host === "world.openfoodfacts.org") return json(fixture(`off-product-${NUTELLA}.json`));
  if (url.host === "search.openfoodfacts.org") return json(fixture("off-search-oat-milk.json"));
  if (url.host === "api.nal.usda.gov") return json(fixture(url.pathname.endsWith(`/food/${BANANA}`) ? `usda-food-${BANANA}.json` : "usda-search-banana.json"));
  throw new Error(`unexpected request to ${url.host}`);
};

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp({ USDA_API_KEY: "test-usda-key" }, { foodHttp });
});
afterAll(() => t.stop());
beforeEach(() => {
  requests.length = 0;
  keys.length = 0;
});

const ZONE = "Europe/Helsinki";
const today = localDateInZone(new Date(), ZONE);
const ago = (days: number) => addDays(today, -days);
async function assistant(email: string) {
  const user = await t.createUser(email, ["nutrition", "body", "activity", "health_metrics", "assistant_access"]);
  await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: ZONE }) });
  return { ...user, ...(await t.connectAssistant(user.api)) };
}

const blank = Object.fromEntries(HEADLINE_KEYS.map((key) => [key, null])) as NutrientValues;
const n = (values: Partial<NutrientValues>): NutrientValues => ({ ...blank, ...values });
const macros = (energyKcal: number, proteinG = 0, carbsG = 0, fatG = 0) => ({ energyKcal, proteinG, carbsG, fatG });

describe("rules for the figures of a meal", () => {
  const item = (name: string, values: Partial<NutrientValues>) => ({ name, nutrients: n(values) });

  it("needs the four main figures on every item, but only energy for a meal given as totals", () => {
    expect(() => checkMealItems([item("Soup", { energyKcal: 200 })], { itemised: true })).toThrow(/item 1 \("Soup"\) has no proteinG, carbsG, fatG/);
    expect(checkMealItems([item("Soup", { energyKcal: 200 })], { itemised: false }).notMeasured).toEqual(["fibreG", "sugarG", "addedSugarG"]);
    expect(() => checkMealItems([item("Soup", { proteinG: 3 })], { itemised: false })).toThrow(/The meal has no energyKcal/);
    expect(() => checkMealItems([], { itemised: true })).toThrow(NutritionRuleError);
    expect(() => checkMealItems(Array.from({ length: 31 }, (_, index) => item(`i${index}`, macros(1))), { itemised: true })).toThrow(/at most 30 items/);
  });

  it("wants fibre, sugar, added sugar, saturated fat and sodium on every item or on none", () => {
    for (const key of ["fibreG", "saturatedFatG", "sodiumMg"] as const) {
      expect(() => checkMealItems([item("A", { ...macros(100), [key]: 1 }), item("B", macros(100))], { itemised: true })).toThrow(new RegExp(`${key} is given for some items but not for item 2 \\("B"\\)`));
    }
    // Caffeine, alcohol and trans fat belong only to the items that have them.
    const checked = checkMealItems([item("Coffee", { ...macros(2), caffeineMg: 95 }), item("Beer", { ...macros(215), alcoholG: 20, transFatG: 0 })], { itemised: true });
    expect(checked.notes).toEqual([]);
  });

  it("refuses added sugar above sugar and sugar without added sugar, and never clamps", () => {
    expect(() => checkMealItems([item("Cola", { ...macros(140), sugarG: 10, addedSugarG: 10.04 })], { itemised: true })).toThrow(/addedSugarG \(10\.04 g\) is more than sugarG \(10 g\)/);
    expect(() => checkMealItems([item("Apple", { ...macros(80), sugarG: 15 })], { itemised: true })).toThrow(/has sugarG but no addedSugarG/);
    expect(checkMealItems([item("Apple", { ...macros(80), sugarG: 15, addedSugarG: 0 })], { itemised: true }).notMeasured).toEqual(["fibreG"]);
  });

  it("keeps saturated fat above fat with a note, and catches slips of unit", () => {
    expect(checkMealItems([item("Butter", { ...macros(70, 0, 0, 8), saturatedFatG: 8.05 })], { itemised: true }).notes).toEqual([]);
    expect(checkMealItems([item("Butter", { ...macros(70, 0, 0, 8), saturatedFatG: 9 })], { itemised: true }).notes[0]).toMatch(/Saturated fat \(9 g\) is more than fat \(8 g\)/);
    expect(checkMealItems([item("Espresso", { ...macros(2), caffeineMg: 0.08 })], { itemised: true }).notes[0]).toMatch(/milligrams/);
    expect(() => checkMealItems([item("Salt", { ...macros(0), sodiumMg: 39_000 })], { itemised: true })).toThrow(/sodiumMg 39000; it must be between 0 and 20000 mg/);
    expect(() => checkMealItems([item("A", macros(15_000)), item("B", macros(15_000))], { itemised: true })).toThrow(/comes to energyKcal 30000/);
  });
});

describe("where figures came from", () => {
  it("labels given figures, keeps labels through an edit and marks unlabelled saved meals", () => {
    const given = n({ energyKcal: 200, proteinG: 5, sugarG: 3, addedSugarG: 1 });
    expect(labelGiven(given, {})).toEqual({ energyKcal: "estimate", proteinG: "estimate", sugarG: "estimate", addedSugarG: "estimate" });
    expect(labelGiven(given, { source: "label", sources: { addedSugarG: "estimate" } })).toEqual({ energyKcal: "label", proteinG: "label", sugarG: "label", addedSugarG: "estimate" });

    const before = { nutrients: n({ energyKcal: 200, proteinG: 5, fibreG: 2 }), nutrientSources: { energyKcal: "usda", proteinG: "usda", fibreG: "usda" } as const };
    // Energy changed, protein was confirmed by the user, fibre was dropped.
    const after = n({ energyKcal: 220, proteinG: 5 });
    expect(relabel(before, after, new Set(["energyKcal", "proteinG", "fibreG"] as const), { sources: { proteinG: "user" } })).toEqual({ energyKcal: "estimate", proteinG: "user" });
    expect(relabel(before, before.nutrients, new Set(), {})).toEqual(before.nutrientSources);
    expect(labelsFromSavedMeal({ nutrients: given })).toMatchObject({ energyKcal: "saved_meal", addedSugarG: "saved_meal" });
  });

  it("rolls item labels up to the meal by value, in whole per cent that add up to 100", () => {
    const items = [
      { nutrients: n({ energyKcal: 100, caffeineMg: 80, fibreG: 0 }), nutrientSources: { energyKcal: "usda", caffeineMg: "label", fibreG: "usda" } as const },
      { nutrients: n({ energyKcal: 100, fibreG: 0 }), nutrientSources: { energyKcal: "estimate", fibreG: "estimate" } as const },
      { nutrients: n({ energyKcal: 100, fibreG: 0 }), nutrientSources: { energyKcal: "label", fibreG: "estimate" } as const },
    ];
    const rolled = mealNutrientSources(items, HEADLINE_KEYS);
    expect(rolled.caffeineMg).toBe("label");
    const shares = (rolled.energyKcal as any).mixed as Array<{ share: number }>;
    expect(shares.map((part) => part.share).sort()).toEqual([33, 33, 34]);
    // All zeros: the items count equally.
    expect(rolled.fibreG).toEqual({ mixed: [{ source: "estimate", share: 67 }, { source: "usda", share: 33 }] });
    expect(rolled.proteinG).toBeUndefined();
    // One item without a label: the meal's share cannot be named.
    expect(mealNutrientSources([...items, { nutrients: n({ energyKcal: 50 }), nutrientSources: null }], HEADLINE_KEYS).energyKcal).toBeUndefined();
    expect(compactSources({ energyKcal: "usda", proteinG: "usda" })).toBe("usda");
    expect(compactSources({ energyKcal: "usda", alcoholG: "label" }, new Set(["alcoholG"] as const))).toBe("usda");
    expect(compactSources(rolled)).toMatchObject({ label: ["caffeineMg"], "mixed: estimate 67%, usda 33%": ["fibreG"] });
    expect(compactSources(null)).toBeNull();
  });
});

describe("goals, limits and averages", () => {
  const goal = (key: string) => DAILY_GOALS.find((entry) => entry.key === key)!;
  const dayOf = (totals: Partial<NutrientValues>, incomplete: string[] = [], meals = 2): NutritionDay => ({ date: "2026-11-01", meals, totals: n(totals), incomplete: incomplete as any, waterMl: null, goals: null });

  it("judges targets, the energy budget and limits differently", () => {
    expect(judgeGoal(goal("proteinG"), 100, 99.96, false)).toMatchObject({ status: "reached" });
    expect(judgeGoal(goal("proteinG"), 100, 60, false)).toMatchObject({ status: "to_go", remaining: 40 });
    expect(judgeGoal(goal("energyKcal"), 2000, 1500, false)).toMatchObject({ status: "under", remaining: 500 });
    expect(judgeGoal(goal("energyKcal"), 2000, 1950, false)).toMatchObject({ status: "near", remaining: 50 });
    expect(judgeGoal(goal("energyKcal"), 2000, 2100, false)).toMatchObject({ status: "over", over: 100 });
    // A limit is a ceiling: nothing "remains" on it.
    const under = judgeGoal(goal("sugarG"), 50, 30, false)!;
    expect(under.status).toBe("under");
    expect(under.remaining).toBeUndefined();
    expect(judgeGoal(goal("sugarG"), 50, 46, false)).toMatchObject({ status: "near" });
    expect(judgeGoal(goal("sugarG"), 50, 61.5, false)).toMatchObject({ status: "over", over: 11.5 });
    // A limit of 0 is real; a target of 0 is no target.
    expect(judgeGoal(goal("alcoholG"), 0, 14, false)).toMatchObject({ status: "over", over: 14 });
    expect(judgeGoal(goal("alcoholG"), 0, 0, false)).toMatchObject({ status: "under" });
    expect(judgeGoal(goal("proteinG"), 0, 10, false)).toBeNull();
    expect(judgeGoal(goal("fibreG"), null, 10, false)).toBeNull();
    expect(judgeGoal(goal("fibreG"), 30, null, false)).toMatchObject({ status: "not_recorded", actual: null });
    // An undercount below a limit says nothing; an undercount already above it is over.
    expect(judgeGoal(goal("sodiumMg"), 2300, 900, true)).toMatchObject({ status: "unknown" });
    expect(judgeGoal(goal("sodiumMg"), 2300, 2600, true)).toMatchObject({ status: "over" });
  });

  it("reads a day against its goals, hiding alcohol when it is off and taking counted exercise off the energy", () => {
    const goals = { effectiveFrom: "2026-01-01", ...(Object.fromEntries(DAILY_GOALS.map((entry) => [entry.key, null])) as any), targetWeightKg: null, energyKcal: 2000, caffeineMg: 400, alcoholG: 20, fibreG: 30 };
    const day = dayOf({ energyKcal: 2200, alcoholG: 30 });
    const lines = judgeDay(day, goals, { alcohol: false });
    expect(lines.map((line) => [line.key, line.status])).toEqual([["energyKcal", "over"], ["fibreG", "not_recorded"], ["caffeineMg", "under"]]);
    // With meals logged, caffeine nobody recorded is none; fibre nobody recorded is unknown.
    expect(lines[2]).toMatchObject({ actual: 0 });
    expect(judgeDay(day, goals, { alcohol: true }).at(-1)).toMatchObject({ key: "alcoholG", status: "over", over: 10 });
    expect(judgeDay(day, goals, { alcohol: false, countedKcal: 250 })[0]).toMatchObject({ key: "energyKcal", goal: 2000, actual: 2200, counted: 250, status: "near", remaining: 50 });
    expect(judgeDay(null, goals, { alcohol: true }).every((line) => line.status === "not_recorded")).toBe(true);
    expect(judgeDay(day, null, { alcohol: true })).toEqual([]);
  });

  it("averages a nutrient over the days where it is whole", () => {
    const result = averageNutrients([
      dayOf({ energyKcal: 2000, fibreG: 20, sodiumMg: 1000, caffeineMg: 100 }),
      dayOf({ energyKcal: 1000, fibreG: 30, sodiumMg: 4000 }, ["sodiumMg"]),
      dayOf({ energyKcal: 1500 }),
      dayOf({}, [], 0),
    ]);
    expect(result.daysWithMeals).toBe(3);
    expect(result.average).toEqual({ energyKcal: 1500, fibreG: 25, sodiumMg: 1000, caffeineMg: 33.3 });
    expect(result.daysCounted).toEqual({ energyKcal: 3, fibreG: 2, sodiumMg: 1, caffeineMg: 3 });
  });

  it("converts alcohol by volume to grams and to drinks", () => {
    // 500 ml of beer at 5% vol.
    expect(alcoholGrams(500, 5)).toBe(19.73);
    expect(alcoholDrinks(28, "us")).toBe(2);
    expect(alcoholDrinks(19.73, "uk")).toBe(2.5);
  });
});

describe("food database details", () => {
  it("maps one USDA food record with its portion sizes", () => {
    const food = mapUsdaFood(fixture(`usda-food-${BANANA}.json`))!;
    expect(food).toMatchObject({ source: "usda", id: BANANA, name: "Bananas, raw", dataType: "SR Legacy", basisQuantity: 100, basisUnit: "g" });
    expect(food.nutrients).toMatchObject({ energyKcal: 89, proteinG: 1.09, carbsG: 22.84, fibreG: 2.6, sugarG: 12.23, addedSugarG: null, saturatedFatG: 0.112, sodiumMg: 1 });
    expect(food.otherNutrients).toMatchObject({ potassium: 358, vitamin_c: 8.7 });
    expect(food.portions).toHaveLength(8);
    expect(food.portions).toContainEqual({ label: MEDIUM, grams: 118 });
    expect(food.portions![0]).toEqual({ label: "1 cup, mashed", grams: 225 });
  });

  it("takes added sugar from Open Food Facts only when it fits, and marks the ones it worked out", () => {
    const product = (nutriments: Record<string, unknown>) => mapOffProduct({ code: "20000001", product_name: "Yoghurt", nutriments: { "energy-kcal_100g": 90, ...nutriments } })!;
    expect(product({ sugars_100g: 12, "added-sugars_100g": 7 })).toMatchObject({ nutrients: { sugarG: 12, addedSugarG: 7 }, addedSugarEstimated: false });
    expect(product({ sugars_100g: 12, "added-sugars_100g": 7, "added-sugars_modifier": "~" }).addedSugarEstimated).toBe(true);
    // More added sugar than sugar cannot be right: left out rather than passed on.
    expect(product({ sugars_100g: 5, "added-sugars_100g": 9 }).nutrients).toMatchObject({ sugarG: 5, addedSugarG: null });
    expect(product({ sugars_100g: 5 }).nutrients.addedSugarG).toBeNull();
  });

  it("returns one food with portions, scales it, and asks the database once", async () => {
    const { call, client, userId } = await assistant("food-detail@example.com");
    await call("search_foods", { query: "banana raw" });
    requests.length = 0;
    keys.length = 0;
    const medium = await call<any>("get_food", { food: { source: "usda", id: BANANA }, portion: MEDIUM.toUpperCase() });
    expect(medium.food).toMatchObject({ source: "usda", id: BANANA, kind: "SR Legacy", figuresPer: "100 g", nutrients: { energyKcal: 89 } });
    expect(medium.portions).toHaveLength(8);
    expect(medium.scaled).toMatchObject({ quantity: 118, unit: "g", nutrients: { energyKcal: 105.02, fibreG: 3.068 } });
    expect(medium.dataCredit).toMatch(/USDA/);
    expect(requests.map((url) => url.pathname)).toEqual([`/fdc/v1/food/${BANANA}`]);
    expect(keys).toEqual(["test-usda-key"]);
    expect(requests[0]!.toString()).not.toContain("test-usda-key");
    expect(requests[0]!.toString()).not.toContain(userId);

    requests.length = 0;
    const two = await call<any>("get_food", { food: { source: "usda", id: BANANA }, quantity: 2, portion: "1 cup, sliced", includeOtherNutrients: true });
    expect(two.scaled).toMatchObject({ quantity: 300, nutrients: { energyKcal: 267 } });
    expect(two.food.otherNutrients.potassium).toBe(358);
    expect((await call<any>("get_food", { food: { source: "usda", id: BANANA }, quantity: 200, unit: "g" })).scaled.nutrients.energyKcal).toBe(178);
    expect((await call<any>("get_food", { food: { source: "usda", id: BANANA } })).scaled).toBeUndefined();
    expect(requests).toEqual([]);

    await expect(call("get_food", { food: { source: "usda", id: BANANA }, portion: "1 bunch" })).rejects.toThrow(/no portion called "1 bunch". Its portions are: "1 cup, mashed" \(225 g\)/);
    await expect(call("get_food", { food: { source: "usda", id: BANANA }, quantity: 1, unit: "g", portion: MEDIUM })).rejects.toThrow(/unit or portion/);
    await expect(call("get_food", { food: { source: "usda", id: "999" } })).rejects.toThrow(/search_foods first/);

    const spread = await call<any>("get_food", { food: { source: "open_food_facts", id: NUTELLA }, quantity: 15, unit: "g" });
    expect(spread.food).toMatchObject({ name: "Nutella", addedSugarIsEstimated: true });
    expect(spread.portions).toBeUndefined();
    expect(spread.scaled.nutrients.energyKcal).toBe(80.85);
    await expect(call("get_food", { food: { source: "open_food_facts", id: NUTELLA }, portion: "1 spoon" })).rejects.toThrow(/No portion sizes are listed/);

    // A database food with sugar but no added sugar needs the assistant's figure; null drops figures the meal cannot complete.
    const banana = { food: { source: "usda", id: BANANA }, quantity: 118, unit: "g" };
    await expect(call("log_meal", { items: [banana] })).rejects.toThrow(/has sugarG but no addedSugarG/);
    const logged = await call<any>("log_meal", { items: [{ ...banana, addedSugarG: 0 }] });
    expect(logged.meal.sources.estimate).toEqual(["addedSugarG"]);
    expect(logged.meal.sources.usda).toEqual(expect.arrayContaining(["energyKcal", "sugarG", "sodiumMg"]));
    await expect(call("log_meal", { items: [banana, { name: "Tea", ...macros(2) }] })).rejects.toThrow(/saturatedFatG is given for some items but not for item 2 \("Tea"\)/);
    const dropped = await call<any>("log_meal", { items: [{ ...banana, fibreG: null, sugarG: null, saturatedFatG: null, sodiumMg: null }, { name: "Tea", ...macros(2) }] });
    expect(dropped.notMeasured).toEqual(["fibreG", "sugarG", "addedSugarG"]);
    expect(dropped.meal.items[0].nutrients.fibreG).toBeUndefined();
    await client.close();
  });
});

describe("search of past meals", () => {
  it("splits a query into at most five lower-case words", () => {
    expect(queryTokens("  Oat  PORRIDGE with a b c d ")).toEqual(["oat", "porridge", "with", "a", "b"]);
  });

  it("groups meals by title and gives typical figures", () => {
    const meal = (name: string | null, date: string, energyKcal: number, extra: Partial<NutrientValues> = {}, items: string[] = []): Meal =>
      ({ id: `${name}-${date}`, name, date, at: `${date}T08:00:00.000Z`, totals: n({ energyKcal, ...extra }), items: items.map((itemName) => ({ name: itemName })) }) as any;
    const groups = groupVariations([
      meal("Porridge with banana", "2026-11-01", 300, { sugarG: 20, addedSugarG: 12 }),
      meal("porridge  with banana.", "2026-11-03", 340, { sugarG: 10 }),
      meal("Porridge with Banana", "2026-11-02", 320, { sugarG: 8, addedSugarG: 2 }),
      meal("Porridge with raisins", "2026-11-04", 400),
      meal(null, "2026-11-05", 150, {}, ["Toast", "Jam"]),
    ]);
    expect(groups.map((group) => [group.label, group.count, group.lastDate])).toEqual([["porridge  with banana.", 3, "2026-11-03"], ["Toast, Jam", 1, "2026-11-05"], ["Porridge with raisins", 1, "2026-11-04"]]);
    // Medians; added sugar from the meals that recorded both sugar figures, never above typical sugar.
    expect(groups[0]!.typical).toEqual({ energyKcal: 320, sugarG: 10, addedSugarG: 7 });
    expect(groups[0]!.lastMealId).toBe("porridge  with banana.-2026-11-03");
  });

  it("finds meals by title, note and item name, and saved meals by name", async () => {
    const { call, client } = await assistant("search-meals@example.com");
    const porridge = (at: string, name: string, kcal: number) => call<any>("log_meal", { at, name, mealType: "breakfast", items: [{ name: "Oats", quantity: 60, unit: "g", ...macros(kcal - 100, 8, 38, 4) }, { name: "Banana", ...macros(100, 1, 23, 0) }] });
    await porridge(`${ago(10)}T08:00`, "Porridge with banana", 300);
    await porridge(`${ago(6)}T08:00`, "porridge with banana.", 340);
    const newest = await porridge(`${ago(2)}T08:00`, "Porridge with banana", 320);
    await call("log_meal", { at: `${ago(5)}T08:00`, name: "Porridge with raisins", totals: macros(410) });
    await call("log_meal", { at: `${ago(4)}T08:00`, name: "Hotel breakfast", items: [{ name: "Oat porridge", ...macros(250, 6, 40, 5) }, { name: "Coffee", ...macros(2) }] });
    await call("log_meal", { at: `${ago(3)}T19:00`, name: "Dinner", note: "Leftover porridge as dessert", totals: macros(600) });
    await call("log_meal", { at: `${ago(400)}T08:00`, name: "Porridge long ago", totals: macros(300) });
    const gone = await call<any>("log_meal", { at: `${ago(1)}T08:00`, name: "Porridge deleted", totals: macros(1) });
    await call("delete_meal", { id: gone.meal.id });
    const saved = await call<any>("save_meal", { name: "Porridge base", totals: macros(250) });
    await call("save_meal", { name: "Chicken salad", items: [{ name: "Chicken", ...macros(200, 30) }] });

    const found = await call<any>("search_meals", { queries: ["PORRIDGE"] });
    expect(found.mealsFound).toBe(6);
    expect(found.savedMeals).toEqual([{ id: saved.id, name: "Porridge base", perServing: { totals: macros(250) } }]);
    expect(found.variations[0]).toEqual({ label: "Porridge with banana", count: 3, lastDate: ago(2), lastMealId: newest.meal.id, typical: { energyKcal: 320, proteinG: 9, carbsG: 61, fatG: 4 } });
    expect(found.variations).toHaveLength(4);
    expect(found.recent).toHaveLength(5);
    expect(found.recent[0]).toMatchObject({ id: newest.meal.id, name: "Porridge with banana", items: 2 });
    expect(found.recent[0].note).toBeUndefined();
    // lastMealId opens the meal in full.
    expect((await call<any>("list_meals", { id: newest.meal.id })).meals[0].items).toHaveLength(2);

    // Every word of a query must be in one place; several queries are alternatives.
    expect((await call<any>("search_meals", { queries: ["banana porridge"] })).mealsFound).toBe(3);
    expect((await call<any>("search_meals", { queries: ["oat porridge"] })).variations.map((group: any) => group.label)).toEqual(["Hotel breakfast"]);
    expect((await call<any>("search_meals", { queries: ["raisins", "leftover dessert"] })).mealsFound).toBe(2);
    expect((await call<any>("search_meals", { queries: ["chicken"] })).savedMeals).toMatchObject([{ name: "Chicken salad" }]);
    expect((await call<any>("search_meals", { queries: ["porridge"], days: 500 })).mealsFound).toBe(7);
    const capped = await call<any>("search_meals", { queries: ["porridge"], limit: 2 });
    expect(capped.mealsFound).toBe(2);
    expect(capped.mealsNote).toMatch(/newest 2/);
    // "%" and "_" are ordinary characters.
    const none = await call<any>("search_meals", { queries: ["100%_"] });
    expect(none).toMatchObject({ mealsFound: 0, variations: [], savedMeals: [] });
    expect(none.hint).toMatch(/Nothing matched/);
    await expect(call("search_meals", { queries: [] })).rejects.toThrow();
    await client.close();
  });
});

describe("saved meals", () => {
  const usual = { name: "Usual breakfast", itemised: true, items: [
    { name: "Oats", quantity: 60, unit: "g", foodSource: null, foodId: null, barcode: null, nutrients: n(macros(220, 8, 38, 4)), otherNutrients: { iron: 2 }, nutrientSources: { energyKcal: "label" as const } },
    { name: "Milk", quantity: 200, unit: "ml", foodSource: null, foodId: null, barcode: null, nutrients: n(macros(90, 7, 10, 3)), otherNutrients: {} },
    { name: "Honey", quantity: null, unit: null, foodSource: null, foodId: null, barcode: null, nutrients: n(macros(60, 0, 16, 0)), otherNutrients: {} },
  ] };

  it("scales by servings, sets single items to an amount and leaves items out", () => {
    const items = portionSavedMeal(usual, 2, [{ item: " milk ", quantity: 100 }], [3]);
    expect(items.map((item) => [item.name, item.quantity, item.nutrients.energyKcal])).toEqual([["Oats", 120, 440], ["Milk", 100, 45]]);
    expect(items[0]!.otherNutrients).toEqual({ iron: 4 });
    // Labels the saved meal carries are kept; figures saved without one are marked as from the saved meal.
    expect(items[0]!.nutrientSources).toMatchObject({ energyKcal: "label", proteinG: "saved_meal" });
    expect(portionSavedMeal(usual, 1, [], []).map((item) => item.nutrients.energyKcal)).toEqual([220, 90, 60]);

    expect(() => portionSavedMeal(usual, 1, [], [1, "Milk", "honey"])).toThrow(/every item/);
    expect(() => portionSavedMeal(usual, 1, [{ item: "Honey", quantity: 10 }], [])).toThrow(/saved without an amount/);
    expect(() => portionSavedMeal(usual, 1, [{ item: 2, quantity: 10 }], ["Milk"])).toThrow(/both itemAmounts and leaveOut/);
    expect(() => portionSavedMeal(usual, 1, [{ item: 2, quantity: 10 }, { item: "Milk", quantity: 20 }], [])).toThrow(/listed twice in itemAmounts/);
    expect(() => portionSavedMeal(usual, 1, [], [1, "Oats"])).toThrow(/listed twice in leaveOut/);
    expect(() => portionSavedMeal(usual, 1, [], ["Cream"])).toThrow(/no item named "Cream". Its items are: 1\. Oats, 2\. Milk, 3\. Honey/);
    expect(() => portionSavedMeal(usual, 1, [], [4])).toThrow(/there is no item 4/);
    expect(() => portionSavedMeal({ ...usual, items: [...usual.items, usual.items[1]!] }, 1, [], ["Milk"])).toThrow(/2 items named "Milk"/);
    expect(() => portionSavedMeal({ ...usual, itemised: false }, 1, [], [1])).toThrow(/totals only/);
  });

  it("logs by name with changes for one logging, and updates without touching logged meals", async () => {
    const { call, client, userId } = await assistant("saved-parity@example.com");
    const saved = await call<any>("save_meal", {
      name: "Usual breakfast",
      mealType: "breakfast",
      note: "Weekdays",
      items: [
        { name: "Oats", quantity: 60, unit: "g", source: "label", ...macros(220, 8, 38, 4) },
        { name: "Milk", quantity: 200, unit: "ml", ...macros(90, 7, 10, 3) },
        { name: "Honey", ...macros(60, 0, 16, 0), source: "user" },
      ],
    });
    expect(saved.perServing).toEqual({ totals: macros(370, 15, 64, 7) });
    await expect(call("save_meal", { name: "usual BREAKFAST", totals: macros(1) })).rejects.toThrow(new RegExp(`already has a saved meal named "Usual breakfast" \\(id ${saved.id}\\)`));
    await expect(call("save_meal", { name: "No figures" })).rejects.toThrow(/exactly one of/);
    await expect(call("save_meal", { totals: macros(1) })).rejects.toThrow(/needs a name/);
    await expect(call("save_meal", { name: "Half", items: [{ name: "x", energyKcal: 1 }] })).rejects.toThrow(/has no proteinG/);

    const logged = await call<any>("log_meal", { savedMealName: "usual BREAKFAST", servings: 2, itemAmounts: [{ item: "Milk", quantity: 100 }], leaveOut: [3], at: `${ago(3)}T07:00` });
    expect(logged.meal).toMatchObject({ name: "Usual breakfast", mealType: "breakfast", totals: macros(485, 19.5, 81, 9.5) });
    expect(logged.meal.items.map((item: any) => [item.name, item.quantity])).toEqual([["Oats", 120], ["Milk", 100]]);
    expect(logged.meal.items.map((item: any) => item.sources)).toEqual(["label", "estimate"]);
    await expect(call("log_meal", { savedMealName: "Usual", at: `${ago(3)}T07:00` })).rejects.toThrow(/No saved meal is named "Usual"/);
    await expect(call("log_meal", { savedMealId: saved.id, savedMealName: "Usual breakfast" })).rejects.toThrow(/not both/);
    await expect(call("log_meal", { totals: macros(1), servings: 2 })).rejects.toThrow(/only apply when logging or planning a saved meal/);
    await expect(call("log_meal", { savedMealId: saved.id, leaveOut: ["Cream"] })).rejects.toThrow(/no item named "Cream"/);

    // A change of name only: items stay. A change of items only: name, type and note stay.
    const renamed = await call<any>("save_meal", { id: saved.id, name: "Weekday breakfast" });
    expect(renamed.perServing.totals.energyKcal).toBe(370);
    const lighter = await call<any>("save_meal", { id: saved.id, items: [{ name: "Oats", quantity: 40, unit: "g", ...macros(147, 5, 25, 3) }] });
    const library = await call<any>("get_food_library", { query: "weekday", detail: "full" });
    expect(library.savedMeals).toMatchObject([{ id: saved.id, name: "Weekday breakfast", mealType: "breakfast", note: "Weekdays", perServing: { totals: { energyKcal: 147 } }, sources: "estimate" }]);
    expect(library.savedMeals[0].items[0]).toMatchObject({ name: "Oats", quantity: 40, nutrients: { energyKcal: 147 } });
    expect((await call<any>("get_food_library", { query: "dinner" })).savedMeals).toEqual([]);
    expect((await call<any>("save_meal", { id: saved.id, note: null, mealType: null })).saved).toBe(true);
    await expect(call("save_meal", { id: saved.id })).rejects.toThrow(/Nothing to change/);
    // The meal logged earlier is as it was.
    expect((await call<any>("list_meals", { id: logged.meal.id })).meals[0]).toEqual(logged.meal);

    // Undo puts back exactly what the saved meal held.
    await call("undo_change", { changeId: (await call<any>("list_changes", {})).changes[0].id });
    await call("undo_change", { changeId: lighter.changeId });
    await call("undo_change", { changeId: renamed.changeId });
    const [restored] = (await call<any>("get_food_library", { detail: "full" })).savedMeals;
    expect(restored).toMatchObject({ name: "Usual breakfast", mealType: "breakfast", note: "Weekdays", perServing: { totals: { energyKcal: 370 } } });
    expect(restored.items.map((item: any) => item.sources)).toEqual(["label", "estimate", "user"]);

    // A saved meal from before sources were kept.
    const old = await putSavedMeal(t.db, userId, { name: "Old favourite", mealType: null, note: null, itemised: true, items: [{ name: "Stew", quantity: 300, unit: "g", foodSource: null, foodId: null, barcode: null, nutrients: n(macros(400, 30, 20, 20)), otherNutrients: {} }] });
    expect((await call<any>("log_meal", { savedMealId: old, servings: 0.5 })).meal).toMatchObject({ totals: { energyKcal: 200 }, sources: "saved_meal" });
    await client.close();
  });
});

describe("goal progress, weight and exercise", () => {
  it("sets targets, limits and a target weight, and judges a day against them", async () => {
    const { call, client, api, userId } = await assistant("progress@example.com");
    const day = ago(2);
    const set = await call<any>("set_nutrition_goals", {
      effectiveFrom: ago(30), energyKcal: 2000, proteinG: 100, fibreG: 30, sugarG: 50, addedSugarG: 25, saturatedFatG: 20, sodiumMg: 2300, caffeineMg: 400, alcoholG: 20, targetWeightKg: 70,
    });
    // Alcohol tracking is off: the limit is stored and not shown.
    expect(set.goals).toEqual({ energyKcal: 2000, proteinG: 100, fibreG: 30, sugarG: 50, addedSugarG: 25, saturatedFatG: 20, caffeineMg: 400, sodiumMg: 2300, targetWeightKg: 70 });
    expect(set.note).toMatch(/alcohol tracking is off/);
    await expect(call("set_nutrition_goals", { sugarG: -1 })).rejects.toThrow();
    await expect(call("set_nutrition_goals", { targetWeightKg: 5 })).rejects.toThrow();

    await call("log_meal", { at: `${day}T12:00`, items: [{ name: "Everything", ...macros(1980, 100, 200, 60), fibreG: 10, sugarG: 60, addedSugarG: 24, saturatedFatG: 10, sodiumMg: 1000 }] });
    await call("log_measurement", { metric: "weight", value: 72.5, at: `${day}T07:00` });
    const progress = await call<any>("get_goal_progress", { date: day });
    expect(progress).toMatchObject({ date: day, meals: 1, goalsFrom: ago(30) });
    expect(progress.progress).toEqual({
      energyKcal: { kind: "budget", goal: 2000, actual: 1980, status: "near", remaining: 20 },
      proteinG: { kind: "target", goal: 100, actual: 100, status: "reached" },
      fibreG: { kind: "target", goal: 30, actual: 10, status: "to_go", remaining: 20 },
      sugarG: { kind: "limit", goal: 50, actual: 60, status: "over", over: 10 },
      addedSugarG: { kind: "limit", goal: 25, actual: 24, status: "near" },
      saturatedFatG: { kind: "limit", goal: 20, actual: 10, status: "under" },
      sodiumMg: { kind: "limit", goal: 2300, actual: 1000, status: "under" },
      caffeineMg: { kind: "limit", goal: 400, actual: 0, status: "under" },
    });
    expect(progress.weight).toEqual({ latestKg: 72.5, measuredOn: day, targetKg: 70, targetMinusLatestKg: -2.5 });
    expect(progress.activeEnergy).toBeUndefined();
    // The weight trend reads the same target.
    expect(await targetWeightKg(t.db, userId, day)).toBe(70);
    expect(await targetWeightKg(t.db, userId, ago(31))).toBeNull();

    // Exercise energy counts against intake; the budget stays 2000.
    await call("log_measurement", { metric: "active_energy", value: 300, at: `${day}T18:00` });
    const active = await call<any>("get_goal_progress", { date: day });
    expect(active.progress.energyKcal).toEqual({ kind: "budget", goal: 2000, actual: 1980, countedActiveKcal: 300, status: "under", remaining: 320 });
    expect(active).toMatchObject({ activeEnergy: { burnedKcal: 300, countedKcal: 300, creditPercent: 100 }, netEnergyKcal: 1680 });
    const summary = await call<any>("get_nutrition_summary", { from: day, to: day });
    expect(summary.days[0]).toMatchObject({ activeEnergy: { burnedKcal: 300, countedKcal: 300 }, netEnergyKcal: 1680 });
    expect(summary.goalProgress.energyKcal).toMatchObject({ goal: 2000, countedActiveKcal: 300, remaining: 320 });
    expect(summary.goals.alcoholG).toBeUndefined();

    // A day with nothing logged has no figures; a day before the goals has no goals.
    const empty = await call<any>("get_goal_progress", { date: ago(5) });
    expect(Object.values(empty.progress).every((line: any) => line.status === "not_recorded" && line.actual === undefined)).toBe(true);
    expect(empty.weight).toMatchObject({ targetKg: 70 });
    expect(await call<any>("get_goal_progress", { date: ago(40) })).toMatchObject({ progress: null, note: expect.stringMatching(/No nutrition goals/) });
    await expect(call("get_goal_progress", { date: addDays(today, 2) })).rejects.toThrow(/future/);

    // Sodium on one of two meals: under the limit nothing can be said, over it the day is over.
    await call("log_meal", { at: `${ago(8)}T12:00`, totals: { ...macros(500), sodiumMg: 500 } });
    await call("log_meal", { at: `${ago(8)}T19:00`, totals: macros(500) });
    expect((await call<any>("get_goal_progress", { date: ago(8) })).progress.sodiumMg).toEqual({ kind: "limit", goal: 2300, actual: 500, status: "unknown", actualIsIncomplete: true });
    await call("log_meal", { at: `${ago(8)}T21:00`, totals: { ...macros(100), sodiumMg: 2500 } });
    expect((await call<any>("get_goal_progress", { date: ago(8) })).progress.sodiumMg).toMatchObject({ actual: 3000, status: "over", over: 700, actualIsIncomplete: true });

    // History: a later entry carries the rest over; null clears one; undo restores the earlier state.
    const later = await call<any>("set_nutrition_goals", { effectiveFrom: ago(1), sugarG: null, caffeineMg: 0, targetWeightKg: 68 });
    expect(later.goals).toMatchObject({ energyKcal: 2000, caffeineMg: 0, targetWeightKg: 68 });
    expect(later.goals.sugarG).toBeUndefined();
    const goals = await call<any>("get_nutrition_goals");
    expect(goals.history.map((entry: any) => [entry.effectiveFrom, entry.targetWeightKg])).toEqual([[ago(1), 68], [ago(30), 70]]);
    expect((await call<any>("get_goal_progress", { date: day })).progress.sugarG.goal).toBe(50);
    await call("undo_change", { changeId: later.changeId });
    expect((await call<any>("get_nutrition_goals")).current).toMatchObject({ effectiveFrom: ago(30), sugarG: 50, caffeineMg: 400 });

    const web = (await (await api(`/api/data/nutrition/day?date=${day}`)).json()) as any;
    expect(web.progress.find((line: any) => line.key === "energyKcal")).toMatchObject({ goal: 2000, actual: 1980, counted: 300, status: "under" });
    expect(web.progress.map((line: any) => line.key)).not.toContain("alcoholG");
    expect(web.goals.alcoholG).toBeNull();
    expect(web).toMatchObject({ weight: { latestKg: 72.5, targetKg: 70, differenceKg: -2.5 }, activeEnergy: { countedKcal: 300 }, netEnergyKcal: 1680 });
    const exported = (await (await api("/api/account/export")).json()) as any;
    expect(exported.nutritionGoals).toMatchObject([{ effectiveFrom: ago(30), sugarG: 50, alcoholG: 20, targetWeightKg: 70 }]);
    await client.close();
  });
});

describe("alcohol tracking", () => {
  it("is off by default, hides without deleting, and can be switched by the assistant or in the profile", async () => {
    const { call, client, api } = await assistant("alcohol@example.com");
    const day = ago(1);
    const beer = await call<any>("log_meal", { at: `${day}T20:00`, mealType: "drink", items: [{ name: "Beer, 500 ml", quantity: 500, unit: "ml", ...macros(215, 2, 18, 0), alcoholG: 19.73, source: "label" }] });
    expect(beer.notes[0]).toMatch(/alcohol tracking is off/);
    expect(beer.meal.totals.alcoholG).toBeUndefined();
    expect(beer.meal.items[0].nutrients.alcoholG).toBeUndefined();
    expect(beer.meal.alcohol).toBeUndefined();
    expect(beer.daySoFar.totals.alcoholG).toBeUndefined();
    await call("set_nutrition_goals", { effectiveFrom: ago(10), alcoholG: 14, energyKcal: 2000 });
    const hiddenSummary = await call<any>("get_nutrition_summary", { from: day, to: day });
    expect(JSON.stringify(hiddenSummary)).not.toContain("alcohol");
    expect(JSON.stringify(await call<any>("get_goal_progress", { date: day }))).not.toContain("alcohol");
    const hiddenWeb = (await (await api(`/api/data/nutrition/day?date=${day}`)).json()) as any;
    expect(hiddenWeb.alcohol).toEqual({ tracking: false, unit: "us" });
    expect(hiddenWeb.day.totals.alcoholG).toBeNull();
    expect(hiddenWeb.meals[0].items[0].nutrients.alcoholG).toBeNull();
    expect(hiddenWeb.meals[0].items[0].nutrientSources.alcoholG).toBeUndefined();
    expect(hiddenWeb.meals[0].sources.alcoholG).toBeUndefined();
    expect(((await (await api(`/api/data/nutrition/days?from=${day}&to=${day}`)).json()) as any).days[0].totals.alcoholG).toBeNull();
    // The export always has everything that is stored.
    expect(((await (await api("/api/account/export")).json()) as any).meals[0].items[0]).toMatchObject({ alcoholG: 19.73, nutrientSources: { alcoholG: "label" } });

    const on = await call<any>("set_alcohol_tracking", { enabled: true, unit: "uk" });
    expect(on).toMatchObject({ saved: true, alcoholTracking: true, alcoholUnit: "uk", note: expect.stringMatching(/UK units/) });
    const [shown] = (await call<any>("list_meals", { from: day, to: day })).meals;
    expect(shown).toMatchObject({ totals: { alcoholG: 19.7 }, alcohol: "2.5 UK units" });
    expect((await call<any>("get_goal_progress", { date: day })).progress.alcoholG).toEqual({ kind: "limit", goal: 14, actual: 19.7, status: "over", over: 5.7 });
    expect((await call<any>("get_nutrition_goals")).current.alcoholG).toBe(14);
    const again = await call<any>("log_meal", { at: `${day}T21:00`, items: [{ name: "Wine", ...macros(120), alcoholG: 14 }] });
    expect(again.notes).toBeUndefined();
    const shownWeb = (await (await api(`/api/data/nutrition/day?date=${day}`)).json()) as any;
    expect(shownWeb).toMatchObject({ alcohol: { tracking: true, unit: "uk" }, day: { totals: { alcoholG: 33.7 } } });
    expect(shownWeb.progress.find((line: any) => line.key === "alcoholG")).toMatchObject({ status: "over" });

    // Leaving the unit out keeps it; nothing to change is said, not recorded.
    expect(await call<any>("set_alcohol_tracking", { enabled: true })).toMatchObject({ saved: false, alcoholUnit: "uk" });
    const off = await call<any>("set_alcohol_tracking", { enabled: false });
    expect(off).toMatchObject({ saved: true, alcoholTracking: false, alcoholUnit: "uk" });
    expect((await call<any>("list_meals", { from: day, to: day })).meals[0].totals.alcoholG).toBeUndefined();
    await call("undo_change", { changeId: off.changeId });
    expect((await (await api("/api/profile")).json()) as any).toMatchObject({ alcoholTracking: true, alcoholUnit: "uk" });
    await call("undo_change", { changeId: on.changeId });
    expect((await (await api("/api/profile")).json()) as any).toMatchObject({ alcoholTracking: false, alcoholUnit: "us" });

    // The web app edits the same setting.
    const patched = await api("/api/profile", { method: "PATCH", body: JSON.stringify({ alcoholTracking: true }) });
    expect((await patched.json()) as any).toMatchObject({ alcoholTracking: true, alcoholUnit: "us", timeZone: ZONE });
    expect((await call<any>("list_meals", { from: day, to: day })).meals[0].alcohol).toBe("1.4 US standard drinks");
    expect((await api("/api/profile", { method: "PATCH", body: JSON.stringify({ alcoholUnit: "pints" }) })).status).toBe(400);
    await client.close();
  });
});

describe("writes that may be sent twice", () => {
  it("writes a meal or water once per idempotency key", async () => {
    const { call, client, userId } = await assistant("twice@example.com");
    const other = await assistant("twice-other@example.com");
    const args = { at: `${ago(1)}T12:00`, name: "Lunch", totals: macros(600), idempotencyKey: "lunch-1" };
    const first = await call<any>("log_meal", args);
    const second = await call<any>("log_meal", args);
    expect(first.deduplicated).toBeUndefined();
    expect(second).toMatchObject({ saved: true, deduplicated: true, meal: { id: first.meal.id } });
    expect(second.changeId).toBeUndefined();
    // The first entry is returned even when the repeat carries other figures.
    expect((await call<any>("log_meal", { ...args, totals: macros(999) })).meal.totals.energyKcal).toBe(600);
    // Two at once.
    const pair = await Promise.all([call<any>("log_meal", { ...args, idempotencyKey: "race" }), call<any>("log_meal", { ...args, idempotencyKey: "race" })]);
    expect(pair[0].meal.id).toBe(pair[1].meal.id);
    expect(pair.filter((result) => result.deduplicated)).toHaveLength(1);
    // Keys belong to one user, and to one kind of entry.
    expect((await other.call<any>("log_meal", args)).deduplicated).toBeUndefined();
    const water = await call<any>("log_water", { volumeMl: 300, at: `${ago(1)}T12:05`, idempotencyKey: "lunch-1" });
    expect(await call<any>("log_water", { volumeMl: 300, at: `${ago(1)}T12:05`, idempotencyKey: "lunch-1" })).toMatchObject({ deduplicated: true, id: water.id, dayTotalMl: 300 });
    const count = await t.db.execute(`select category, count(*)::int as n from events where user_id = '${userId}' group by category order by category`);
    expect(count.rows).toEqual([{ category: "hydration", n: 1 }, { category: "meal", n: 2 }]);
    expect((await call<any>("list_changes", {})).changes.filter((change: any) => change.tool === "log_meal")).toHaveLength(2);

    await call("delete_meal", { id: first.meal.id });
    await expect(call("log_meal", args)).rejects.toThrow(/has since been deleted.*new key/);
    await call("delete_water", { id: water.id });
    await expect(call("log_water", { volumeMl: 300, idempotencyKey: "lunch-1" })).rejects.toThrow(/has since been deleted/);
    await expect(call("log_meal", { ...args, idempotencyKey: "x".repeat(256) })).rejects.toThrow();
    await client.close();
    await other.client.close();
  });
});

describe("editing a meal", () => {
  const stored = async (id: string) => ({
    event: (await t.db.execute(`select to_jsonb(e) - 'updated_at' as row from events e where id = '${id}'`)).rows[0],
    details: (await t.db.execute(`select to_jsonb(d) as row from meal_details d where event_id = '${id}'`)).rows[0],
    items: (await t.db.execute(`select to_jsonb(mi) - 'created_at' as row from meal_items mi where event_id = '${id}' order by position`)).rows,
    tail: (await t.db.execute(`select n.meal_item_id, n.nutrient, n.amount from meal_item_nutrients n join meal_items mi on mi.id = n.meal_item_id where mi.event_id = '${id}' order by 1, 2`)).rows,
  });

  it("changes every field, keeps sources through edits and scaling, and undo restores the exact rows", async () => {
    const { call, client } = await assistant("edit@example.com");
    await call("search_foods", { barcode: NUTELLA });
    const logged = await call<any>("log_meal", {
      at: `${ago(2)}T08:00`,
      mealType: "second_breakfast",
      name: "Toast",
      note: "At the desk",
      items: [
        { name: "Bread", quantity: 80, unit: "g", source: "label", ...macros(200, 7, 38, 2), sugarG: 3, addedSugarG: 1, saturatedFatG: 0.4, sodiumMg: 320, otherNutrients: { iron: 1.2 } },
        { food: { source: "open_food_facts", id: NUTELLA }, quantity: 20, unit: "g" },
      ],
    });
    expect(logged.meal.mealType).toBe("second_breakfast");
    const [bread, spread] = logged.meal.items;
    const original = await stored(logged.meal.id);
    expect((original.items[0] as any).row.nutrient_sources).toMatchObject({ energyKcal: "label", sodiumMg: "label" });
    expect((original.items[1] as any).row.nutrient_sources).toMatchObject({ energyKcal: "open_food_facts", addedSugarG: "estimate" });

    const edited = await call<any>("update_meal", {
      id: logged.meal.id,
      at: `${ago(3)}T09:15`,
      mealType: "afternoon_snack",
      name: null,
      note: "Corrected",
      updateItems: [
        { id: bread.id, name: "Rye bread", sodiumMg: 300, proteinG: 7, sources: { proteinG: "user" }, otherNutrients: { iron: 2 } },
        { id: spread.id, quantity: 40 },
      ],
      addItems: [{ name: "Butter", quantity: 10, unit: "g", ...macros(72, 0, 0, 8), sugarG: 0, addedSugarG: 0, saturatedFatG: 5, sodiumMg: 60 }],
    });
    expect(edited.meal).toMatchObject({ date: ago(3), localTime: `${ago(3)}T09:15`, mealType: "afternoon_snack", note: "Corrected" });
    expect(edited.meal.name).toBeUndefined();
    const [rye, doubled, butter] = edited.meal.items;
    // Sodium changed (now an estimate), protein was confirmed by the user, the rest is still from the label.
    expect(rye.sources).toEqual({ label: ["energyKcal", "carbsG", "fatG", "sugarG", "addedSugarG", "saturatedFatG"], user: ["proteinG"], estimate: ["sodiumMg"] });
    expect(rye).toMatchObject({ id: bread.id, name: "Rye bread", otherNutrients: { iron: 2 } });
    // A changed quantity scales the figures and keeps where they came from.
    expect(doubled).toMatchObject({ id: spread.id, quantity: 40, nutrients: { energyKcal: 215.6 }, sources: spread.sources });
    expect(butter.sources).toBe("estimate");

    const replaced = await call<any>("update_meal", { id: logged.meal.id, replaceItems: [{ name: "Porridge", ...macros(300, 10, 50, 6) }] });
    expect(replaced.meal.items.map((item: any) => item.name)).toEqual(["Porridge"]);
    expect(replaced.notMeasured).toEqual(["fibreG", "sugarG", "addedSugarG"]);
    // Totals only: later changes name just the figures that change.
    const flat = await call<any>("update_meal", { id: logged.meal.id, totals: { ...macros(500, 20, 60, 15), source: "user" } });
    expect(flat.meal).toMatchObject({ totalsOnly: true, sources: "user" });
    const patched = await call<any>("update_meal", { id: logged.meal.id, totals: { fibreG: 8 } });
    expect(patched.meal).toMatchObject({ totals: { ...macros(500, 20, 60, 15), fibreG: 8 }, sources: { user: ["energyKcal", "proteinG", "carbsG", "fatG"], estimate: ["fibreG"] } });
    await expect(call("update_meal", { id: logged.meal.id, totals: { energyKcal: null } })).rejects.toThrow(/has no energyKcal/);
    await expect(call("update_meal", { id: logged.meal.id, totals: { sugarG: 4 } })).rejects.toThrow(/sugarG but no addedSugarG/);
    await expect(call("update_meal", { id: logged.meal.id, totals: macros(1), replaceItems: [{ name: "x", ...macros(1) }] })).rejects.toThrow(/one kind of item change/);
    const itemised = await call<any>("update_meal", { id: logged.meal.id, replaceItems: [{ name: "Soup", ...macros(250, 9, 30, 8) }] });
    expect(itemised.meal.totalsOnly).toBeUndefined();

    for (const change of [itemised, patched, flat, replaced]) await call("undo_change", { changeId: change.changeId });
    expect((await call<any>("list_meals", { id: logged.meal.id })).meals[0]).toEqual(edited.meal);
    await call("undo_change", { changeId: edited.changeId });
    expect(await stored(logged.meal.id)).toEqual(original);
    expect((await call<any>("list_meals", { id: logged.meal.id })).meals[0]).toEqual(logged.meal);
    await client.close();
  });

  it("cuts a long listing at a day boundary and says where to continue", async () => {
    const { call, client } = await assistant("long-list@example.com");
    const items = Array.from({ length: 30 }, (_, index) => ({ name: `Ingredient number ${index + 1} of a long recipe`, quantity: 10 + index, unit: "g", ...macros(10, 1, 1, 0.5), fibreG: 0.2, sugarG: 0.1, addedSugarG: 0, saturatedFatG: 0.1, sodiumMg: 5 }));
    for (let back = 8; back >= 1; back--) await call("log_meal", { at: `${ago(back)}T12:00`, name: `Recipe ${back}`, items });
    await call("log_water", { volumeMl: 200, at: `${ago(1)}T09:00` });
    const compact = await call<any>("list_meals", { from: ago(8), to: today });
    expect(compact.meals).toHaveLength(8);
    expect(compact.more).toBeUndefined();
    expect(compact.water).toHaveLength(1);

    const first = await call<any>("list_meals", { from: ago(8), to: today, detail: "full" });
    expect(first.meals.length).toBeGreaterThan(0);
    expect(first.meals.length).toBeLessThan(8);
    expect(JSON.stringify(first.meals).length).toBeLessThanOrEqual(40_000);
    expect(first.more).toMatchObject({ from: addDays(first.to, 1), to: today, hint: expect.stringMatching(/Call list_meals again/) });
    expect(first.water).toEqual([]);
    const names: string[] = first.meals.map((meal: any) => meal.name);
    for (let next = first.more; next; ) {
      const page = await call<any>("list_meals", { from: next.from, to: next.to, detail: "full" });
      names.push(...page.meals.map((meal: any) => meal.name));
      next = page.more;
    }
    expect(names).toEqual([8, 7, 6, 5, 4, 3, 2, 1].map((back) => `Recipe ${back}`));
    await expect(call("list_meals", { from: ago(100), to: today })).rejects.toThrow(/at most 62 days/);
    await client.close();
  });
});
