/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */
import { readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { localDateInZone } from "../src/ingest/time.js";
import { portionFactor } from "../src/mcp/tools/nutrition.js";
import { FOOD_LOOKUP_USER_AGENT, createFoodLookup, mapOffProduct, mapUsdaFood } from "../src/nutrition/foods.js";
import { sumNutrients } from "../src/read/nutrition.js";
import { startTestApp } from "./harness.js";

// Responses recorded from the public services on 2026-12-02 (USDA nutrient rows trimmed to the fields used).
const fixture = (name: string) => JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures/food", name), "utf8"));
const NUTELLA = "3017624010701";
const GRANOLA_BARCODE = "628451529095";

/** Stands in for Open Food Facts and FoodData Central, and keeps what was asked of them. */
const requests: Array<{ url: URL; headers: Headers }> = [];
let offSearchDown = false;
const foodHttp: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  requests.push({ url, headers: new Headers(init?.headers) });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.host === "world.openfoodfacts.org") return json(fixture(url.pathname.includes(NUTELLA) ? `off-product-${NUTELLA}.json` : "off-product-missing.json"));
  if (url.host === "search.openfoodfacts.org") return offSearchDown ? new Response("<html>Page temporarily unavailable</html>", { status: 503 }) : json(fixture("off-search-oat-milk.json"));
  if (url.host === "api.nal.usda.gov") return json(fixture(url.searchParams.get("query")!.includes("banana") ? "usda-search-banana.json" : "usda-search-granola-bar.json"));
  throw new Error(`unexpected request to ${url.host}`);
};

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp({ USDA_API_KEY: "test-usda-key" }, { foodHttp });
});
afterAll(() => t.stop());
beforeEach(() => {
  requests.length = 0;
  offSearchDown = false;
});

const ALL = ["nutrition", "body", "activity", "assistant_access"] as const;
async function assistant(email: string, timeZone = "Europe/Helsinki") {
  const user = await t.createUser(email, [...ALL]);
  await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone }) });
  const connected = await t.connectAssistant(user.api);
  return { ...user, ...connected };
}

describe("food database mappers", () => {
  it("maps an Open Food Facts product to figures per 100 g in the right units", () => {
    const food = mapOffProduct(fixture(`off-product-${NUTELLA}.json`).product)!;
    expect(food).toMatchObject({ source: "open_food_facts", id: NUTELLA, name: "Nutella", brand: "Ferrero", basisQuantity: 100, basisUnit: "g", servingQuantity: null });
    expect(food.nutrients).toMatchObject({ energyKcal: 539, proteinG: 6.3, carbsG: 57.5, fatG: 30.9, sugarG: 56.3, addedSugarG: 0, saturatedFatG: 10.6 });
    // Open Food Facts gives sodium in grams; Supabody stores milligrams.
    expect(food.nutrients.sodiumMg).toBe(43);
    // Not on the label: not measured, which is different from zero.
    expect(food.nutrients.fibreG).toBeNull();
    expect(food.nutrients.caffeineMg).toBeNull();
  });

  it("maps Open Food Facts search hits, including ones with little data", () => {
    const hits = fixture("off-search-oat-milk.json").hits.map(mapOffProduct);
    expect(hits[0]).toMatchObject({ name: "Oat Milk", brand: "Califia Farms", servingQuantity: 100, nutrients: { energyKcal: null } });
    expect(hits[2]).toMatchObject({ brand: "santal", nutrients: { fibreG: 0 } });
    expect(hits[2].nutrients.sodiumMg).toBeCloseTo(64.17, 1);
    expect(mapOffProduct({ nonsense: true })).toBeNull();
  });

  it("converts long-tail Open Food Facts nutrients from grams to mg and µg", () => {
    const food = mapOffProduct({ code: "1", product_name: "Fortified drink", nutrition_data_per: "100ml", nutriments: { "energy-kj_100g": 180, "vitamin-d_100g": 0.00000075, "calcium_100g": 0.12, "caffeine_100g": 0.032, alcohol_100g: 5 } })!;
    expect(food.basisUnit).toBe("ml");
    expect(food.nutrients.energyKcal).toBeCloseTo(43.02, 1);
    expect(food.nutrients.caffeineMg).toBe(32);
    expect(food.nutrients.alcoholG).toBeCloseTo(3.945, 3);
    expect(food.otherNutrients).toEqual({ vitamin_d: 0.75, calcium: 120 });
  });

  it("maps USDA foods, with micronutrients in µg where the catalogue says so", () => {
    const [legacy, foundation] = fixture("usda-search-banana.json").foods.map(mapUsdaFood);
    expect(legacy).toMatchObject({ source: "usda", id: "173944", name: "Bananas, raw", basisQuantity: 100, basisUnit: "g", barcode: null });
    expect(legacy.nutrients).toMatchObject({ energyKcal: 89, proteinG: 1.09, carbsG: 22.8, fatG: 0.33, fibreG: 2.6, sugarG: 12.2, sodiumMg: 1, caffeineMg: 0, alcoholG: 0, addedSugarG: null });
    expect(legacy.otherNutrients).toMatchObject({ potassium: 358, vitamin_a: 3, vitamin_c: 8.7, folate: 20, vitamin_b12: 0, selenium: 1 });
    // Foundation foods number total sugars differently and report fewer nutrients.
    expect(foundation.nutrients).toMatchObject({ energyKcal: 85, sugarG: 15.8, sodiumMg: null });

    const [bar] = fixture("usda-search-granola-bar.json").foods.map(mapUsdaFood);
    expect(bar).toMatchObject({ brand: "GLUTENULL", barcode: GRANOLA_BARCODE, servingQuantity: 20, nutrients: { energyKcal: 300, transFatG: 0 } });
    // Vitamin A is given in IU only here: left out rather than stored in the wrong unit.
    expect(bar.otherNutrients.vitamin_a).toBeUndefined();
  });
});

describe("portions and sums", () => {
  it("converts quantities to a multiple of the food's stated amount", () => {
    const per100g = { source: "usda" as const, name: "Rice", basisQuantity: 100, basisUnit: "g", servingQuantity: 45 };
    expect(portionFactor(per100g, 150, "g")).toBe(1.5);
    expect(portionFactor(per100g, 0.2, "kg")).toBe(2);
    expect(portionFactor(per100g, 2, "serving")).toBeCloseTo(0.9);
    expect(() => portionFactor(per100g, 1, "cup")).toThrow(/g, kg, oz or lb or serving/);
    expect(() => portionFactor({ ...per100g, servingQuantity: null }, 1, "serving")).toThrow(/no known serving size/);
    const own = { source: "user_food" as const, name: "Protein bar", basisQuantity: 1, basisUnit: "bar", servingQuantity: 1 };
    expect(portionFactor(own, 2, "bar")).toBe(2);
    expect(portionFactor(own, 0.5, "serving")).toBe(0.5);
  });

  it("never counts a missing value as zero", () => {
    const item = (energyKcal: number | null, fibreG: number | null) => ({ nutrients: { ...(mapOffProduct({ code: "0" })!.nutrients), energyKcal, fibreG } });
    const sum = sumNutrients([item(100, 2), item(250, null)]);
    expect(sum.totals).toMatchObject({ energyKcal: 350, fibreG: 2, proteinG: null });
    expect(sum.incomplete).toEqual(["fibreG"]);
  });
});

describe("food lookup", () => {
  it("searches both databases, caches the answer and sends nothing about the user", async () => {
    const { call, client, userId } = await assistant("search@example.com");
    const first = await call<any>("search_foods", { query: "Banana  RAW" });
    expect(first.databasesAsked).toEqual(["open_food_facts", "usda"]);
    expect(first.foods.map((food: any) => food.source)).toEqual(["usda", "usda", "open_food_facts"]);
    expect(first.foods[0]).toMatchObject({ id: "173944", name: "Bananas, raw", figuresPer: "100 g", nutrients: { energyKcal: 89 } });
    expect(first.foods[0].otherNutrients).toBeUndefined();
    expect(first.dataCredit.join(" ")).toMatch(/Open Food Facts.*Open Database License/);
    expect(requests.map((request) => request.url.host).sort()).toEqual(["api.nal.usda.gov", "search.openfoodfacts.org"]);
    for (const request of requests) {
      expect(request.headers.get("user-agent")).toBe(FOOD_LOOKUP_USER_AGENT);
      expect(request.headers.get("cookie")).toBeNull();
      expect(request.headers.get("authorization")).toBeNull();
      const sent = `${request.url} ${[...request.headers].flat().join(" ")}`;
      expect(sent).not.toContain(userId);
      expect(sent).not.toContain("search@example.com");
      // The key goes in a header, never in the address.
      expect(request.url.toString()).not.toContain("test-usda-key");
    }
    expect(requests.find((request) => request.url.host === "api.nal.usda.gov")!.headers.get("x-api-key")).toBe("test-usda-key");
    expect(requests.find((request) => request.url.host === "search.openfoodfacts.org")!.url.searchParams.get("q")).toBe("banana raw");

    requests.length = 0;
    const again = await call<any>("search_foods", { query: "banana raw", includeOtherNutrients: true, limit: 1 });
    expect(requests).toEqual([]);
    expect(again.foods.map((food: any) => food.id)).toEqual(["173944", "8410285100418"]);
    expect(again.foods[0].otherNutrients.potassium).toBe(358);
    await expect(call("search_foods", {})).rejects.toThrow(/either query or barcode/);
    await client.close();
  });

  it("keeps Open Food Facts data in its own tables with its licence", async () => {
    const rows = await t.db.execute("select code, license, attribution from off_products where found");
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const row of rows.rows as any[]) expect(row).toMatchObject({ license: "ODbL-1.0", attribution: expect.stringContaining("Open Food Facts") });
    const usda = await t.db.execute("select count(*)::int as n from usda_foods");
    expect((usda.rows[0] as any).n).toBe(2);
  });

  it("looks up a barcode, remembers misses and falls back to USDA", async () => {
    const { call, client } = await assistant("barcode@example.com");
    const found = await call<any>("search_foods", { barcode: NUTELLA });
    expect(found.foods).toMatchObject([{ source: "open_food_facts", id: NUTELLA, name: "Nutella", brand: "Ferrero", nutrients: { energyKcal: 539 } }]);
    await call("search_foods", { barcode: NUTELLA });
    expect(requests.length).toBe(1);

    requests.length = 0;
    const fallback = await call<any>("search_foods", { barcode: GRANOLA_BARCODE });
    expect(fallback.foods).toMatchObject([{ source: "usda", id: "522183", serving: "20 g (20 GRM)" }]);
    expect(requests.map((request) => request.url.host)).toEqual(["world.openfoodfacts.org", "api.nal.usda.gov"]);
    requests.length = 0;
    await call("search_foods", { barcode: GRANOLA_BARCODE });
    expect(requests).toEqual([]);

    const none = await call<any>("search_foods", { barcode: "00000000" });
    expect(none.foods).toEqual([]);
    expect(none.hint).toMatch(/label/);
    await expect(call("search_foods", { barcode: "12ab" })).rejects.toThrow();
    await client.close();
  });

  it("reports a database that is down and still answers from the other", async () => {
    const { call, client } = await assistant("down@example.com");
    offSearchDown = true;
    const result = await call<any>("search_foods", { query: "granola bar" });
    expect(result.unavailable).toEqual([{ source: "open_food_facts", reason: "not reachable right now" }]);
    expect(result.foods).toMatchObject([{ source: "usda", id: "522183" }]);
    await client.close();
  });

  it("works with Open Food Facts alone when there is no USDA key, and holds back when asked too often", async () => {
    const lookup = createFoodLookup({ db: t.db, http: foodHttp });
    expect(lookup.sources).toEqual(["open_food_facts"]);
    const result = await lookup.search("oat milk", 5, "user-a");
    expect(result.foods.map((food) => food.source)).toEqual(["open_food_facts"]);
    expect(requests.map((request) => request.url.host)).toEqual(["search.openfoodfacts.org"]);
    expect((await lookup.barcode(GRANOLA_BARCODE, "user-a")).foods).toEqual([]);
    expect(await lookup.get("usda", "nope", "user-a")).toBeNull();

    // The server-wide limit: eight searches a minute, whoever makes them.
    requests.length = 0;
    for (let index = 0; index < 7; index++) await lookup.search(`oat milk ${index}`, 5, `user-${index}`);
    const limited = await lookup.search("oat milk one too many", 5, "user-z");
    expect(limited.unavailable).toEqual([{ source: "open_food_facts", reason: "busy; try again in a minute" }]);
    expect(requests.length).toBe(7);
  });

  it("gives each user a share of the limit, so one user cannot use it up for everyone", async () => {
    const lookup = createFoodLookup({ db: t.db, http: foodHttp });
    requests.length = 0;
    // Half of the eight searches a minute is one user's share.
    for (let index = 0; index < 4; index++) expect((await lookup.search(`budget ${index}`, 5, "greedy")).unavailable).toEqual([]);
    for (let index = 4; index < 12; index++) {
      expect((await lookup.search(`budget ${index}`, 5, "greedy")).unavailable).toEqual([{ source: "open_food_facts", reason: "busy; try again in a minute" }]);
    }
    expect(requests.length).toBe(4);
    // Refused requests did not count against the server's limit: someone else still gets through.
    expect((await lookup.search("budget other user", 5, "modest")).unavailable).toEqual([]);
    // An answer already stored costs nothing.
    expect((await lookup.search("budget 0", 5, "greedy")).unavailable).toEqual([]);
    expect(requests.length).toBe(5);

    // Product reads have the same rule (30 of 60 a minute).
    requests.length = 0;
    for (let index = 0; index < 30; index++) await lookup.barcode(String(40000000 + index), "greedy");
    expect((await lookup.barcode("40000999", "greedy")).unavailable).toEqual([{ source: "open_food_facts", reason: "busy; try again in a minute" }]);
    expect((await lookup.barcode("40000999", "modest")).unavailable).toEqual([]);
    expect(requests.length).toBe(31);
  });

  it("never asks a database for, or remembers, an id that database could not have", async () => {
    const { call, client } = await assistant("junk-id@example.com");
    requests.length = 0;
    const stored = async () => Number((await t.db.execute(sql`select count(*)::int as n from off_products`)).rows[0]!.n);
    const before = await stored();
    for (const id of ["../../cgi/x?y=1#z", "abc", "12 34", "1".repeat(25), "5449000000996; drop"]) {
      await expect(call("log_meal", { items: [{ food: { source: "open_food_facts", id }, quantity: 100, unit: "g" }] })).rejects.toThrow(/No Open Food Facts food with id/);
    }
    await expect(call("log_meal", { items: [{ food: { source: "usda", id: "12x" }, quantity: 100, unit: "g" }] })).rejects.toThrow(/No USDA food with id/);
    const lookup = createFoodLookup({ db: t.db, http: foodHttp });
    expect(await lookup.barcode("not-a-barcode", "user-a")).toEqual({ foods: [], unavailable: [] });
    expect(requests).toEqual([]);
    expect(await stored()).toBe(before);
    // What a database sends back is held to the same form.
    expect(mapOffProduct({ code: "../x", product_name: "Odd", nutriments: { "energy-kcal_100g": 1 } })).toBeNull();
    expect(mapUsdaFood({ fdcId: "1/2", description: "Odd" })).toBeNull();
    await client.close();
  });
});

describe("meals", () => {
  it("lists the nutrition tools with titles and the right permissions", async () => {
    const { client } = await assistant("tools-n@example.com");
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const reads = ["search_foods", "get_food", "list_meals", "search_meals", "get_nutrition_summary", "get_goal_progress", "get_food_library", "get_nutrition_goals", "get_meal_plan"];
    const writes = ["log_meal", "update_meal", "delete_meal", "log_water", "delete_water", "save_meal", "save_custom_food", "delete_saved_item", "set_nutrition_goals", "set_alcohol_tracking", "plan_meal", "confirm_planned_meal", "update_planned_meal", "delete_planned_meal"];
    for (const name of reads) {
      expect(byName.get(name)?.annotations, name).toMatchObject({ readOnlyHint: true });
      expect((byName.get(name)!._meta as any).securitySchemes[0].scopes, name).toEqual(["data:read"]);
    }
    for (const name of writes) {
      expect(byName.get(name)?.annotations, name).toMatchObject({ readOnlyHint: false });
      expect((byName.get(name)!._meta as any).securitySchemes[0].scopes, name).toEqual(["data:write"]);
    }
    for (const name of [...reads, ...writes]) expect(byName.get(name)!.title, name).toBeTruthy();
    expect(byName.get("log_meal")!.description).toMatch(/estimates/);
    expect(byName.get("delete_meal")!.annotations).toMatchObject({ destructiveHint: true });
    await client.close();
  });

  it("logs an itemised meal from figures and from a database food, and says where each figure came from", async () => {
    const { call, client } = await assistant("meal@example.com");
    await call("search_foods", { barcode: NUTELLA });
    const logged = await call<any>("log_meal", {
      at: "2026-11-30T07:30",
      mealType: "breakfast",
      note: "Before the long run",
      items: [
        { name: "Toast, 2 slices", quantity: 2, unit: "slice", source: "label", energyKcal: 190, proteinG: 7, carbsG: 36, fatG: 2, fibreG: 3, sugarG: 3, addedSugarG: 2, saturatedFatG: 0.5, sodiumMg: 340 },
        // The database has no fibre figure for it, so the assistant adds its own.
        { food: { source: "open_food_facts", id: NUTELLA }, quantity: 15, unit: "g", fibreG: 0.5 },
        { name: "Coffee, black", quantity: 250, unit: "ml", energyKcal: 2, proteinG: 0.3, carbsG: 0, fatG: 0, fibreG: 0, sugarG: 0, addedSugarG: 0, saturatedFatG: 0, sodiumMg: 5, caffeineMg: 95, otherNutrients: { potassium: 116 } },
      ],
    });
    expect(logged.saved).toBe(true);
    expect(logged.meal).toMatchObject({ date: "2026-11-30", localTime: "2026-11-30T07:30", mealType: "breakfast", note: "Before the long run" });
    const [toast, spread, coffee] = logged.meal.items;
    expect(toast).toMatchObject({ name: "Toast, 2 slices", quantity: 2, unit: "slice", nutrients: { energyKcal: 190 } });
    expect(toast.nutrients.caffeineMg).toBeUndefined();
    expect(toast.sources).toBe("label");
    // Open Food Facts marks this product's added sugar as worked out from the ingredients.
    expect(spread.sources.estimate).toEqual(["fibreG", "addedSugarG"]);
    expect(spread.sources.open_food_facts).toEqual(expect.arrayContaining(["energyKcal", "sugarG", "sodiumMg"]));
    expect(coffee.sources).toBe("estimate");
    // The meal's own label per nutrient: one source, or shares that add up to 100.
    expect(logged.meal.sources["mixed: label 70%, open_food_facts 29%, estimate 1%"]).toEqual(["energyKcal"]);
    expect(logged.meal.sources["mixed: label 86%, estimate 14%"]).toEqual(["fibreG"]);
    expect(logged.meal.sources.estimate).toEqual(["caffeineMg"]);
    expect(spread).toMatchObject({ name: "Nutella (Ferrero)", food: { source: "open_food_facts", id: NUTELLA }, barcode: NUTELLA, nutrients: { energyKcal: 80.85, sodiumMg: 6.45, addedSugarG: 0 } });
    expect(coffee.otherNutrients).toEqual({ potassium: 116 });
    // Caffeine is given only where there is some: that does not make its total incomplete.
    expect(logged.meal.totals).toMatchObject({ energyKcal: 272.9, fibreG: 3.5, caffeineMg: 95 });
    expect(logged.meal.incomplete).toBeUndefined();
    expect(logged.notMeasured).toBeUndefined();
    expect(logged.daySoFar).toMatchObject({ date: "2026-11-30", meals: 1 });

    const day = await call<any>("list_meals", { from: "2026-11-30", to: "2026-11-30", detail: "full" });
    expect(day.meals).toHaveLength(1);
    expect(day.meals[0].items.map((item: any) => item.id)).toEqual(logged.meal.items.map((item: any) => item.id));
    // The default listing is one line per meal: no note, items or sources.
    const [line] = (await call<any>("list_meals", { from: "2026-11-30", to: "2026-11-30" })).meals;
    expect(line).toEqual({ id: logged.meal.id, date: "2026-11-30", localTime: "2026-11-30T07:30", mealType: "breakfast", name: "Toast, 2 slices, Nutella (Ferrero), Coffee, black", totals: logged.meal.totals, items: 3, hasNote: true });
    expect((await call<any>("list_meals", { id: logged.meal.id })).meals[0]).toEqual(day.meals[0]);

    const summary = await call<any>("get_nutrition_summary", { from: "2026-11-29", to: "2026-11-30", includeOtherNutrients: true });
    expect(summary.days).toHaveLength(1);
    expect(summary.days[0]).toMatchObject({ date: "2026-11-30", meals: 1, totals: { energyKcal: 272.9 } });
    expect(summary.days[0].totals.alcoholG).toBeUndefined();
    expect(summary.days[0].incomplete).toBeUndefined();
    expect(summary.days[0].waterMl).toBeUndefined();
    expect(summary.otherNutrients).toEqual({ itemsLogged: 3, nutrients: [{ nutrient: "potassium", amount: 116, unit: "mg", itemsWithValue: 1 }] });
    expect(summary.goals).toBeNull();

    await expect(call("log_meal", { items: [{ name: "Mystery snack" }] })).rejects.toThrow(/energyKcal/);
    await expect(call("log_meal", { items: [{ name: "Mystery snack", energyKcal: 100 }] })).rejects.toThrow(/item 1 \("Mystery snack"\) has no proteinG, carbsG, fatG/);
    // Labels round, so saturated fat above fat is saved as given, with a note.
    const butter = await call<any>("log_meal", { items: [{ name: "Butter", energyKcal: 70, proteinG: 0, carbsG: 0, fatG: 8, saturatedFatG: 12 }] });
    expect(butter.notes[0]).toMatch(/part of fat/);
    expect(butter.notMeasured).toEqual(["fibreG", "sugarG", "addedSugarG"]);
    await expect(call("log_meal", { items: [{ food: { source: "usda", id: "999" }, quantity: 1, unit: "g" }] })).rejects.toThrow(/search_foods first/);
    await expect(call("log_meal", { items: [{ food: { source: "open_food_facts", id: NUTELLA }, quantity: 1, unit: "serving" }] })).rejects.toThrow(/no known serving size/);
    await expect(call("log_meal", { at: "2999-01-01", totals: { energyKcal: 1 } })).rejects.toThrow(/future/);
    await expect(call("log_meal", { totals: { energyKcal: 1 }, items: [{ name: "x", energyKcal: 1 }] })).rejects.toThrow(/exactly one/);
    expect((await call<any>("list_meals", { from: "2026-11-30", to: "2026-11-30" })).meals).toHaveLength(1);
    await client.close();
  });

  it("files a meal under the user's local day, and defaults to now", async () => {
    const { call, client } = await assistant("zones@example.com", "America/Los_Angeles");
    // 23:30 in Los Angeles is already the next day in UTC.
    const late = await call<any>("log_meal", { at: "2026-10-30T23:30", name: "Late snack", totals: { energyKcal: 150 } });
    expect(late.meal).toMatchObject({ date: "2026-10-30", localTime: "2026-10-30T23:30", totalsOnly: true, name: "Late snack" });
    expect(late.meal.items).toBeUndefined();
    const stored = await t.db.execute(`select start_at, utc_offset_seconds, time_zone, local_date::text as local_date from events where id = '${late.meal.id}'`);
    expect(stored.rows[0]).toMatchObject({ utc_offset_seconds: -25200, time_zone: "America/Los_Angeles", local_date: "2026-10-30" });
    expect(new Date((stored.rows[0] as any).start_at).toISOString()).toBe("2026-10-31T06:30:00.000Z");
    // An exact instant keeps the offset it was given with.
    const abroad = await call<any>("log_meal", { at: "2026-10-29T08:00:00+09:00", totals: { energyKcal: 400 } });
    expect(abroad.meal).toMatchObject({ date: "2026-10-29", localTime: "2026-10-29T08:00" });

    const now = await call<any>("log_meal", { totals: { energyKcal: 500, proteinG: 30 } });
    const today = localDateInZone(new Date(), "America/Los_Angeles");
    expect(now.meal.date).toBe(today);
    expect(now.meal.mealType).toBe("other");
    const todays = await call<any>("list_meals");
    expect(todays).toMatchObject({ from: today, to: today });
    expect(todays.meals.map((meal: any) => meal.id)).toEqual([now.meal.id]);
    const overview = await call<any>("get_overview");
    expect(overview.nutrition).toMatchObject({ latestEntryDate: today, daysWithMealsLast7: 1, today: { meals: 1, energyKcal: 500, proteinG: 30, waterMl: null }, goals: null });
    await client.close();
  });

  it("updates items, rescales a changed quantity, and undoes each step", async () => {
    const { call, client } = await assistant("update@example.com");
    const logged = await call<any>("log_meal", {
      at: "2026-11-28T12:30",
      mealType: "lunch",
      items: [
        { name: "Rice, cooked", quantity: 150, unit: "g", energyKcal: 195, proteinG: 4, carbsG: 42, fatG: 0.5 },
        { name: "Chicken breast", quantity: 120, unit: "g", energyKcal: 198, proteinG: 37, carbsG: 0, fatG: 4.3 },
      ],
    });
    const [rice, chicken] = logged.meal.items;

    const changed = await call<any>("update_meal", {
      id: logged.meal.id,
      name: "Lunch at work",
      at: "2026-11-28T13:00",
      updateItems: [{ id: rice.id, quantity: 300 }, { id: chicken.id, fatG: 4, source: "user" }],
      addItems: [{ name: "Olive oil", quantity: 10, unit: "g", energyKcal: 88, proteinG: 0, carbsG: 0, fatG: 10 }],
    });
    expect(changed.meal).toMatchObject({ name: "Lunch at work", localTime: "2026-11-28T13:00" });
    expect(changed.meal.items[0]).toMatchObject({ id: rice.id, quantity: 300, nutrients: { energyKcal: 390, carbsG: 84 } });
    expect(changed.meal.items[1]).toMatchObject({ id: chicken.id, nutrients: { energyKcal: 198, fatG: 4 } });
    // Only the figure that changed takes the new source; the rest keep theirs.
    expect(changed.meal.items[1].sources).toEqual({ estimate: ["energyKcal", "proteinG", "carbsG"], user: ["fatG"] });
    await expect(call("update_meal", { id: logged.meal.id, updateItems: [{ id: chicken.id, proteinG: null }] })).rejects.toThrow(/has no proteinG/);
    expect(changed.meal.items).toHaveLength(3);
    expect(changed.meal.totals.energyKcal).toBe(676);

    const removed = await call<any>("update_meal", { id: logged.meal.id, removeItemIds: [chicken.id] });
    expect(removed.meal.items.map((item: any) => item.name)).toEqual(["Rice, cooked", "Olive oil"]);
    await expect(call("undo_change", { changeId: changed.changeId })).rejects.toThrow(/changed again later/);
    await call("undo_change", { changeId: removed.changeId });
    await call("undo_change", { changeId: changed.changeId });
    const [restored] = (await call<any>("list_meals", { from: "2026-11-28", to: "2026-11-28", detail: "full" })).meals;
    expect(restored).toMatchObject({ localTime: "2026-11-28T12:30", totals: { energyKcal: 393, proteinG: 41 }, sources: "estimate" });
    expect(restored.name).toBeUndefined();
    expect(restored.items.map((item: any) => item.id)).toEqual([rice.id, chicken.id]);

    const flattened = await call<any>("update_meal", { id: logged.meal.id, totals: { energyKcal: 420 } });
    expect(flattened.meal).toMatchObject({ totalsOnly: true, totals: { energyKcal: 420 } });
    await expect(call("update_meal", { id: logged.meal.id, addItems: [{ name: "x", energyKcal: 1 }] })).rejects.toThrow(/totals only/);
    await call("undo_change", { changeId: flattened.changeId });

    await expect(call("update_meal", { id: logged.meal.id })).rejects.toThrow(/Nothing to change/);
    await expect(call("update_meal", { id: logged.meal.id, removeItemIds: [rice.id, chicken.id] })).rejects.toThrow(/at least one item/);
    await expect(call("update_meal", { id: logged.meal.id, updateItems: [{ id: rice.id, quantity: 1, unit: "cup" }] })).rejects.toThrow(/cannot rescale/);
    await expect(call("update_meal", { id: logged.meal.id, updateItems: [{ id: logged.meal.id, name: "x" }] })).rejects.toThrow(/no item with id/);

    const deleted = await call<any>("delete_meal", { id: logged.meal.id });
    expect(deleted.daySoFar).toEqual({ date: "2026-11-28", meals: 0, totals: {} });
    expect((await call<any>("get_nutrition_summary", { from: "2026-11-28", to: "2026-11-28" })).days).toEqual([]);
    await expect(call("delete_meal", { id: logged.meal.id })).rejects.toThrow(/already deleted/);
    await expect(call("update_meal", { id: logged.meal.id, name: "x" })).rejects.toThrow(/deleted/);
    await call("undo_change", { changeId: deleted.changeId });
    expect((await call<any>("list_meals", { from: "2026-11-28", to: "2026-11-28" })).meals).toHaveLength(1);
    // Undoing the original log removes the meal.
    await call("undo_change", { changeId: logged.changeId });
    expect((await call<any>("list_meals", { from: "2026-11-28", to: "2026-11-28" })).meals).toEqual([]);
    await client.close();
  });
});

describe("water and goals", () => {
  it("logs water, sets targets with history and reports progress", async () => {
    const { call, client } = await assistant("goals@example.com");
    expect(await call<any>("get_nutrition_goals")).toEqual({ current: null, history: [] });
    expect((await call<any>("get_overview")).nutrition).toBeUndefined();

    const first = await call<any>("set_nutrition_goals", { effectiveFrom: "2026-11-01", energyKcal: 2400, proteinG: 130, waterMl: 2500 });
    expect(first.goals).toEqual({ energyKcal: 2400, proteinG: 130, waterMl: 2500 });
    const second = await call<any>("set_nutrition_goals", { effectiveFrom: "2026-11-20", energyKcal: 2200, waterMl: null });
    // Values not given carry over; null removes a target.
    expect(second.goals).toEqual({ energyKcal: 2200, proteinG: 130 });

    await call("log_meal", { at: "2026-11-10T12:00", totals: { energyKcal: 900, proteinG: 50 } });
    await call("log_meal", { at: "2026-11-10T19:00", name: "Soup", totals: { energyKcal: 300 } });
    const glass = await call<any>("log_water", { volumeMl: 500, at: "2026-11-10T09:00" });
    const another = await call<any>("log_water", { volumeMl: 750, at: "2026-11-10T15:00" });
    expect(glass).toMatchObject({ date: "2026-11-10", dayTotalMl: 500, dayTargetMl: 2500 });
    expect(another.dayTotalMl).toBe(1250);

    const early = await call<any>("get_nutrition_summary", { from: "2026-11-10", to: "2026-11-10" });
    expect(early.days).toEqual([{ date: "2026-11-10", meals: 2, totals: { energyKcal: 1200, proteinG: 50 }, incomplete: ["proteinG"], waterMl: 1250 }]);
    expect(early.goals).toMatchObject({ effectiveFrom: "2026-11-01", energyKcal: 2400 });
    expect(early.goalProgress).toEqual({
      date: "2026-11-10",
      energyKcal: { kind: "budget", goal: 2400, actual: 1200, status: "under", remaining: 1200 },
      proteinG: { kind: "target", goal: 130, actual: 50, status: "to_go", remaining: 80, actualIsIncomplete: true },
      waterMl: { kind: "target", goal: 2500, actual: 1250, status: "to_go", remaining: 1250 },
    });
    const later = await call<any>("get_nutrition_summary", { from: "2026-11-05", to: "2026-11-25" });
    expect(later.goals).toMatchObject({ effectiveFrom: "2026-11-20", energyKcal: 2200 });
    expect(later.goalsNote).toMatch(/2026-11-20/);
    // A day with nothing logged has no figure to compare, not a zero.
    expect(later.goalProgress.energyKcal).toEqual({ kind: "budget", goal: 2200, status: "not_recorded" });
    // Protein is missing on one meal of the only day, so that day does not count towards its average.
    expect(later.averagePerDayWithMeals).toEqual({ energyKcal: 1200 });
    expect(later.daysWithMeals).toBe(1);
    expect((await call<any>("get_nutrition_goals")).history).toHaveLength(2);

    expect((await call<any>("list_meals", { from: "2026-11-10", to: "2026-11-10" })).water).toEqual([
      { id: glass.id, date: "2026-11-10", localTime: "2026-11-10T09:00", volumeMl: 500 },
      { id: another.id, date: "2026-11-10", localTime: "2026-11-10T15:00", volumeMl: 750 },
    ]);
    const removed = await call<any>("delete_water", { id: glass.id });
    expect((await call<any>("get_nutrition_summary", { from: "2026-11-10", to: "2026-11-10" })).days[0].waterMl).toBe(750);
    await call("undo_change", { changeId: removed.changeId });
    await call("undo_change", { changeId: another.changeId });
    expect((await call<any>("get_nutrition_summary", { from: "2026-11-10", to: "2026-11-10" })).days[0].waterMl).toBe(500);
    await expect(call("delete_water", { id: another.id })).rejects.toThrow(/already deleted/);
    await expect(call("log_water", { volumeMl: 0 })).rejects.toThrow();

    await call("undo_change", { changeId: second.changeId });
    expect((await call<any>("get_nutrition_goals")).current).toEqual({ effectiveFrom: "2026-11-01", energyKcal: 2400, proteinG: 130, waterMl: 2500 });
    const replaced = await call<any>("set_nutrition_goals", { effectiveFrom: "2026-11-01", fibreG: 30 });
    await call("undo_change", { changeId: replaced.changeId });
    expect((await call<any>("get_nutrition_goals")).current.fibreG).toBeUndefined();
    await expect(call("set_nutrition_goals", {})).rejects.toThrow(/at least one goal/);
    expect((await call<any>("get_overview")).nutrition.goals).toMatchObject({ energyKcal: 2400 });
    await client.close();
  });
});

describe("saved meals and custom foods", () => {
  it("saves a meal, logs it again, and restores it after deletion", async () => {
    const { call, client } = await assistant("saved@example.com");
    const logged = await call<any>("log_meal", { at: "2026-11-27T07:00", mealType: "breakfast", items: [{ name: "Porridge", quantity: 60, unit: "g", energyKcal: 220, proteinG: 8, carbsG: 38, fatG: 4, fibreG: 6 }, { name: "Milk", quantity: 200, unit: "ml", energyKcal: 90, proteinG: 7, carbsG: 10, fatG: 3, fibreG: 0 }] });
    const saved = await call<any>("save_meal", { name: "Usual breakfast", fromMealId: logged.meal.id });
    expect(saved).toMatchObject({ name: "Usual breakfast", perServing: { totals: { energyKcal: 310 } } });

    const again = await call<any>("log_meal", { savedMealId: saved.id, servings: 2, at: "2026-11-28T07:00" });
    expect(again.meal).toMatchObject({ name: "Usual breakfast", mealType: "breakfast", totals: { energyKcal: 620, fibreG: 12 } });
    expect(again.meal.items[0]).toMatchObject({ name: "Porridge", quantity: 120 });
    expect(again.meal.items[0].id).not.toBe(logged.meal.items[0].id);

    const replaced = await call<any>("save_meal", { id: saved.id, name: "Usual breakfast", totals: { energyKcal: 300 } });
    expect((await call<any>("get_food_library")).savedMeals).toMatchObject([{ id: saved.id, perServing: { totals: { energyKcal: 300 } } }]);
    await call("undo_change", { changeId: replaced.changeId });
    const library = await call<any>("get_food_library");
    expect(library.savedMeals).toMatchObject([{ id: saved.id, name: "Usual breakfast", mealType: "breakfast", perServing: { totals: { energyKcal: 310 } } }]);
    expect(library.savedMeals[0].items).toEqual(["1. Porridge (60 g)", "2. Milk (200 ml)"]);

    const deleted = await call<any>("delete_saved_item", { kind: "saved_meal", id: saved.id });
    await expect(call("log_meal", { savedMealId: saved.id })).rejects.toThrow(/get_food_library/);
    await call("undo_change", { changeId: deleted.changeId });
    expect((await call<any>("get_food_library")).savedMeals).toMatchObject([{ id: saved.id }]);
    await call("undo_change", { changeId: saved.changeId });
    expect((await call<any>("get_food_library")).savedMeals).toEqual([]);
    await expect(call("save_meal", { id: saved.id, name: "x", totals: { energyKcal: 1 } })).rejects.toThrow(/No saved meal/);
    await client.close();
  });

  it("defines a custom food, finds it in search and logs it by serving", async () => {
    const { call, client } = await assistant("custom@example.com");
    const made = await call<any>("save_custom_food", { name: "Home granola", servingQuantity: 50, servingUnit: "g", barcode: "40000001", energyKcal: 230, proteinG: 6, carbsG: 30, fatG: 9, fibreG: 4, otherNutrients: { iron: 2 } });
    expect(made.food).toMatchObject({ source: "user_food", figuresPer: "50 g", nutrients: { energyKcal: 230 }, otherNutrients: { iron: 2 } });
    const id = made.food.id as string;

    const byName = await call<any>("search_foods", { query: "granola" });
    expect(byName.foods[0]).toMatchObject({ source: "user_food", id });
    requests.length = 0;
    expect((await call<any>("search_foods", { barcode: "40000001" })).foods).toMatchObject([{ source: "user_food", id }]);
    expect(requests).toEqual([]);

    const logged = await call<any>("log_meal", { at: "2026-11-26T08:00", items: [{ food: { source: "user_food", id }, quantity: 75, unit: "g" }, { food: { source: "user_food", id }, quantity: 2, unit: "serving" }] });
    expect(logged.meal.items[0]).toMatchObject({ name: "Home granola", nutrients: { energyKcal: 345, proteinG: 9, fibreG: 6 }, otherNutrients: { iron: 3 } });
    expect(logged.meal.items[1].nutrients.energyKcal).toBe(460);
    expect(logged.meal.sources).toBe("user_food");
    // A changed unit on an item that knows its food is recalculated from that food.
    const rescaled = await call<any>("update_meal", { id: logged.meal.id, updateItems: [{ id: logged.meal.items[0].id, quantity: 1, unit: "serving" }] });
    expect(rescaled.meal.items[0].nutrients.energyKcal).toBe(230);

    const changed = await call<any>("save_custom_food", { id, name: "Home granola", servingQuantity: 1, servingUnit: "bowl", energyKcal: 250 });
    expect(changed.food.figuresPer).toBe("1 bowl");
    await call("undo_change", { changeId: changed.changeId });
    const removed = await call<any>("delete_saved_item", { kind: "custom_food", id });
    await expect(call("log_meal", { items: [{ food: { source: "user_food", id }, quantity: 1, unit: "serving" }] })).rejects.toThrow(/No custom food/);
    await call("undo_change", { changeId: removed.changeId });
    expect((await call<any>("get_food_library")).customFoods).toMatchObject([{ id, figuresPer: "50 g", barcode: "40000001", nutrients: { energyKcal: 230, proteinG: 6 }, otherNutrients: { iron: 2 } }]);
    // Meals logged from it keep their figures whatever happens to the food.
    expect((await call<any>("list_meals", { from: "2026-11-26", to: "2026-11-26" })).meals[0].totals.energyKcal).toBe(690);
    await client.close();
  });
});

describe("what the user has allowed", () => {
  it("stores nothing without nutrition consent or without write permission", async () => {
    const noConsent = await t.createUser("no-nutrition@example.com", ["assistant_access", "body"]);
    const first = await t.connectAssistant(noConsent.api);
    for (const [tool, args] of [
      ["log_meal", { totals: { energyKcal: 100 } }],
      ["log_water", { volumeMl: 250 }],
      ["set_nutrition_goals", { energyKcal: 2000 }],
      ["save_custom_food", { name: "x", servingQuantity: 1, servingUnit: "g", energyKcal: 1 }],
      ["save_meal", { name: "x", totals: { energyKcal: 1 } }],
    ] as const) {
      await expect(first.call(tool, args), tool).rejects.toThrow(/"Nutrition" data/);
    }
    await first.client.close();
    const counts = await t.db.execute(`select count(*)::int as n from events where user_id = '${noConsent.userId}'`);
    expect((counts.rows[0] as any).n).toBe(0);

    const readOnlyUser = await t.createUser("readonly-n@example.com", [...ALL]);
    const readOnly = await t.connectAssistant(readOnlyUser.api, ["data:read"]);
    await expect(readOnly.call("log_meal", { totals: { energyKcal: 100 } })).rejects.toThrow(/read-only/);
    await expect(readOnly.call("log_water", { volumeMl: 250 })).rejects.toThrow(/read-only/);
    expect((await readOnly.call<any>("list_meals")).meals).toEqual([]);
    await readOnly.client.close();
  });

  it("never shows or changes another user's nutrition data", async () => {
    const alice = await assistant("alice-n@example.com");
    const bob = await assistant("bob-n@example.com");
    const meal = await alice.call<any>("log_meal", { at: "2026-11-25T12:00", items: [{ name: "Salad", energyKcal: 250, proteinG: 5, carbsG: 20, fatG: 15 }] });
    const water = await alice.call<any>("log_water", { volumeMl: 300, at: "2026-11-25T12:05" });
    const food = await alice.call<any>("save_custom_food", { name: "Alice's bread", servingQuantity: 100, servingUnit: "g", energyKcal: 240 });
    const saved = await alice.call<any>("save_meal", { name: "Alice's salad", fromMealId: meal.meal.id });
    await alice.call("set_nutrition_goals", { energyKcal: 2100 });

    expect((await bob.call<any>("list_meals", { from: "2026-11-25", to: "2026-11-25" }))).toMatchObject({ meals: [], water: [] });
    expect((await bob.call<any>("get_food_library"))).toEqual({ savedMeals: [], customFoods: [] });
    expect((await bob.call<any>("get_nutrition_goals")).current).toBeNull();
    expect((await bob.call<any>("search_foods", { query: "alice" })).foods.filter((found: any) => found.source === "user_food")).toEqual([]);
    await expect(bob.call("update_meal", { id: meal.meal.id, name: "Mine" })).rejects.toThrow(/No meal/);
    await expect(bob.call("delete_meal", { id: meal.meal.id })).rejects.toThrow(/No meal/);
    await expect(bob.call("delete_water", { id: water.id })).rejects.toThrow(/No water entry/);
    await expect(bob.call("save_meal", { name: "Copy", fromMealId: meal.meal.id })).rejects.toThrow(/No meal/);
    await expect(bob.call("log_meal", { savedMealId: saved.id })).rejects.toThrow(/No saved meal/);
    await expect(bob.call("log_meal", { items: [{ food: { source: "user_food", id: food.food.id }, quantity: 1, unit: "serving" }] })).rejects.toThrow(/No custom food/);
    await expect(bob.call("delete_saved_item", { kind: "custom_food", id: food.food.id })).rejects.toThrow(/No custom food/);
    await expect(bob.call("undo_change", { changeId: meal.changeId })).rejects.toThrow(/No change/);
    await alice.client.close();
    await bob.client.close();
  });
});

describe("dashboard API, export and deletion", () => {
  it("serves read-only day and trend data, exports every table and deletes it all with the account", async () => {
    const { api, call, client, userId } = await assistant("web@example.com");
    for (const route of ["/api/data/nutrition/day", "/api/data/nutrition/days"]) expect((await t.app.request(route)).status, route).toBe(401);

    const empty = (await (await api("/api/data/nutrition/day")).json()) as any;
    expect(empty).toMatchObject({ meals: [], water: [], day: null, goals: null, latestEntryDate: null });
    expect(empty.date).toBe(localDateInZone(new Date(), "Europe/Helsinki"));

    await call("search_foods", { barcode: NUTELLA });
    await call("set_nutrition_goals", { effectiveFrom: "2026-11-01", energyKcal: 2300, waterMl: 2000 });
    const meal = await call<any>("log_meal", { at: "2026-11-20T08:00", mealType: "breakfast", name: "Breakfast", items: [{ name: "Bread", energyKcal: 200, proteinG: 6, carbsG: 38, fatG: 2, sugarG: 3, addedSugarG: 1, saturatedFatG: 0.5, sodiumMg: 300, otherNutrients: { iron: 1.5 } }, { food: { source: "open_food_facts", id: NUTELLA }, quantity: 20, unit: "g" }] });
    await call("log_meal", { at: "2026-11-21T13:00", totals: { energyKcal: 700, proteinG: 35 } });
    await call("log_water", { volumeMl: 400, at: "2026-11-20T10:00" });
    const gone = await call<any>("log_meal", { at: "2026-11-20T21:00", totals: { energyKcal: 999 } });
    await call("delete_meal", { id: gone.meal.id });
    await call("save_custom_food", { name: "Trail mix", servingQuantity: 30, servingUnit: "g", energyKcal: 150 });
    await call("save_meal", { name: "Breakfast", fromMealId: meal.meal.id });
    const tomorrow = new Date(Date.parse(`${localDateInZone(new Date(), "Europe/Helsinki")}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    await call("plan_meal", { meals: [{ plannedFor: tomorrow, savedMealName: "Breakfast" }] });

    const day = (await (await api("/api/data/nutrition/day?date=2026-11-20")).json()) as any;
    expect(day).toMatchObject({ date: "2026-11-20", latestEntryDate: "2026-11-21", goals: { energyKcal: 2300, waterMl: 2000, proteinG: null } });
    expect(day.meals).toHaveLength(1);
    expect(day.meals[0]).toMatchObject({ name: "Breakfast", mealType: "breakfast", utcOffsetSeconds: 7200, totals: { energyKcal: 307.8, fibreG: null } });
    expect(day.meals[0].items[1]).toMatchObject({ foodSource: "open_food_facts", foodId: NUTELLA, nutrients: { energyKcal: 107.8 } });
    expect(day.water).toMatchObject([{ volumeMl: 400 }]);
    expect(day.day).toMatchObject({ meals: 1, waterMl: 400, totals: { energyKcal: 307.8 }, incomplete: [] });
    // Where the figures came from, per item and rolled up for the meal.
    expect(day.meals[0].items[0].nutrientSources.energyKcal).toBe("estimate");
    expect(day.meals[0].items[1].nutrientSources.energyKcal).toBe("open_food_facts");
    expect(day.meals[0].sources.energyKcal).toEqual({ mixed: [{ source: "estimate", share: 65 }, { source: "open_food_facts", share: 35 }] });
    expect(day.meals[0].sources.sodiumMg.mixed[0]).toEqual({ source: "estimate", share: 97 });
    expect(day.alcohol).toEqual({ tracking: false, unit: "us" });
    expect(day.progress).toEqual([
      { key: "energyKcal", kind: "budget", unit: "kcal", goal: 2300, actual: 307.8, incomplete: false, status: "under", remaining: 1992.2 },
      { key: "waterMl", kind: "target", unit: "ml", goal: 2000, actual: 400, incomplete: false, status: "to_go", remaining: 1600 },
    ]);
    expect(day.weight).toBeNull();

    const trend = (await (await api("/api/data/nutrition/days?from=2026-11-01&to=2026-11-30")).json()) as any;
    expect(trend).toMatchObject({ from: "2026-11-01", to: "2026-11-30" });
    expect(trend.days.map((entry: any) => [entry.date, entry.totals.energyKcal, entry.waterMl])).toEqual([["2026-11-20", 307.8, 400], ["2026-11-21", 700, null]]);
    expect(trend.days[0].goals.energyKcal).toBe(2300);
    expect(((await (await api("/api/data/nutrition/days?from=1990-01-01&to=2026-11-30")).json()) as any).from).toBe("2025-11-26");

    // Nothing here can be written from the web.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect((await api("/api/data/nutrition/day", { method, body: "{}" })).status, method).toBe(404);
    }

    const exported = (await (await api("/api/account/export")).json()) as any;
    expect(exported.meals).toHaveLength(3);
    expect(exported.meals[0]).toMatchObject({ category: "meal", mealType: "breakfast", localDate: "2026-11-20", deletedAt: null });
    expect(exported.meals[0].items).toMatchObject([
      { name: "Bread", energyKcal: 200, fibreG: null, otherNutrients: { iron: 1.5 }, nutrientSources: { energyKcal: "estimate" } },
      { foodSource: "open_food_facts", foodId: NUTELLA, barcode: NUTELLA, nutrientSources: { energyKcal: "open_food_facts" } },
    ]);
    expect(exported.profile).toMatchObject({ alcoholTracking: false, alcoholUnit: "us" });
    expect(exported.meals.filter((entry: any) => entry.deletedAt !== null)).toHaveLength(1);
    expect(exported.water).toMatchObject([{ category: "hydration", volumeMl: 400 }]);
    expect(exported.customFoods).toMatchObject([{ name: "Trail mix", energyKcal: 150 }]);
    expect(exported.savedMeals).toMatchObject([{ name: "Breakfast" }]);
    expect(exported.nutritionGoals).toMatchObject([{ effectiveFrom: "2026-11-01", energyKcal: 2300 }]);
    expect(exported.plannedMeals).toMatchObject([{ name: "Breakfast", plannedDate: tomorrow, status: "planned", items: [{ name: "Bread" }, { foodSource: "open_food_facts" }] }]);
    expect(exported.nutritionNote).toMatch(/Open Food Facts/);
    // Meals do not leak into the workout and sleep sections.
    expect(exported.workouts).toEqual([]);
    expect(exported.sleep).toEqual([]);
    expect(JSON.stringify(exported)).not.toContain("user_id");
    await client.close();

    const owned = `(select count(*) from events where user_id = '${userId}')::int as events, (select count(*) from meal_items where user_id = '${userId}')::int as items,
      (select count(*) from user_foods where user_id = '${userId}')::int as foods, (select count(*) from saved_meals where user_id = '${userId}')::int as saved,
      (select count(*) from nutrition_goals where user_id = '${userId}')::int as goals, (select count(*) from planned_meals where user_id = '${userId}')::int as planned`;
    const orphans = "(select count(*) from meal_details d where not exists (select 1 from events e where e.id = d.event_id))::int as details, " +
      "(select count(*) from meal_item_nutrients n where not exists (select 1 from meal_items i where i.id = n.meal_item_id))::int as tail, " +
      "(select count(*) from hydration_details h where not exists (select 1 from events e where e.id = h.event_id))::int as water";
    expect((await t.db.execute(`select ${owned}`)).rows[0]).toEqual({ events: 4, items: 4, foods: 1, saved: 1, goals: 1, planned: 1 });
    const tailBefore = ((await t.db.execute("select count(*)::int as n from meal_item_nutrients")).rows[0] as any).n;
    const deleted = await api("/api/account", { method: "DELETE", body: JSON.stringify({ confirmEmail: "web@example.com" }) });
    expect(deleted.status).toBe(200);
    expect((await t.db.execute(`select ${owned}`)).rows[0]).toEqual({ events: 0, items: 0, foods: 0, saved: 0, goals: 0, planned: 0 });
    expect((await t.db.execute(`select ${orphans}`)).rows[0]).toEqual({ details: 0, tail: 0, water: 0 });
    expect(((await t.db.execute("select count(*)::int as n from meal_item_nutrients")).rows[0] as any).n).toBeLessThan(tailBefore);
    // The shared food cache is not personal data and stays.
    expect(((await t.db.execute("select count(*)::int as n from off_products")).rows[0] as any).n).toBeGreaterThan(0);
  });
});
