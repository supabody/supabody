/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */
import { HEADLINE_KEYS, IMPORT_MEALS_PER_CALL, IMPORT_NUTRIENT_LIMITS } from "@supabody/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, events, mealImportMeals, mealImports } from "../src/db/schema/index.js";
import { NUTRIENT_LIMITS } from "../src/nutrition/meal-rules.js";
import { startTestApp } from "./harness.js";

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ALL = ["nutrition", "body", "activity", "assistant_access"] as const;
async function assistant(email: string, timeZone = "Europe/Helsinki", consents: readonly string[] = ALL) {
  const user = await t.createUser(email, [...consents] as never);
  await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone }) });
  const connected = await t.connectAssistant(user.api);
  return { ...user, ...connected };
}

// Written by hand in the layout of a per-food diary export: amount with its unit in one cell, 12-hour times.
const SERVINGS = `Day,Time,Group,Food Name,Amount,Energy (kcal),Caffeine (mg),Sodium (mg),Carbs (g),Fiber (g),Sugars (g),Fat (g),Saturated (g),Protein (g),Category
2026-03-02,7:40 AM,Breakfast,"Oats, rolled, dry",60.00 g,227.40,0.00,3.60,40.62,6.06,0.59,3.90,0.67,7.92,Breakfast Cereals
2026-03-02,7:40 AM,Breakfast,"Coffee, brewed",1.00 cup,2.37,94.80,4.74,0.00,0.00,0.00,0.05,0.00,0.28,Beverages
2026-03-02,12:55 PM,Lunch,Lentil soup,1.50 cup,279.00,,1140.00,40.50,12.00,3.90,5.40,0.90,18.00,Soups
2026-03-03,7:15 PM,Dinner,Rice bowl,1.00 bowl,520.00,,,,,,,,,Mixed
2026-03-03,7:15 PM,Dinner,Mystery,1.00 each,minus,,,,,,,,,Mixed
`;

// A per-meal summary export: no food names, only totals per meal and day.
const SUMMARY = `Date,Meal,Calories,Fat (g),Carbohydrates (g),Protein (g),Sodium (mg)
2026-03-02,Breakfast,412,14.2,52.5,21.3,310
2026-03-02,Lunch,655,22,71,38,980
`;

describe("importing a food diary through the assistant", () => {
  it("turns away a request larger than any real call, and answers a crafted file with a plain refusal", async () => {
    const tooLarge = await t.app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", "content-length": String(3 * 1024 * 1024) }, body: "x".repeat(3 * 1024 * 1024) });
    expect(tooLarge.status).toBe(413);
    const user = await assistant("import-crafted@example.com");
    const started = Date.now();
    await expect(user.call("preview_meal_import", { csv: `date,(${" ".repeat(20_000)}x\n2026-03-02,1\n` })).rejects.toThrow(/longer than 2000 characters/);
    await expect(user.call("get_weight_trend", { to: "2025-13-01" })).rejects.toThrow(/does not exist/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("previews a file without saving, imports it, and keeps missing figures missing", async () => {
    const { call, userId } = await assistant("import@example.com");
    const preview = await call<any>("preview_meal_import", { csv: SERVINGS });
    expect(preview).toMatchObject({ usable: true, app: "cronometer", appDetected: true, wouldImport: 3, alreadyImported: 0, linesWithProblems: 1 });
    expect(preview.problems[0]).toMatchObject({ line: 6 });
    expect(preview.problems[0].problem).toMatch(/not a number/);
    expect(preview.columns.find((column: any) => column.header === "Food Name").readAs).toBe("name");
    expect(preview.sample[0]).toMatchObject({ date: "2026-03-02", time: "07:40", mealType: "breakfast", items: ["Oats, rolled, dry (60 g)", "Coffee, brewed (1 cup)"] });
    expect(preview.next).toMatch(/import_meals/);
    expect(await t.db.select().from(events).where(eq(events.userId, userId))).toHaveLength(0);

    const imported = await call<any>("import_meals", { csv: SERVINGS });
    expect(imported).toMatchObject({ saved: true, app: "cronometer", source: "import_cronometer", imported: 3, alreadyImported: 0, failed: 0, from: "2026-03-02", to: "2026-03-03", linesWithProblems: 1 });
    expect(imported.importId).toMatch(/^[0-9a-f-]{36}$/);
    expect(imported.changeId).toBeGreaterThan(0);
    // From a file only what was not imported is listed, to keep the result short.
    expect(imported.rows).toEqual([]);

    const listed = await call<any>("list_meals", { from: "2026-03-02", to: "2026-03-03", detail: "full" });
    expect(listed.meals).toHaveLength(3);
    const [breakfast, lunch, dinner] = listed.meals;
    expect(breakfast).toMatchObject({ date: "2026-03-02", localTime: "2026-03-02T07:40", mealType: "breakfast" });
    expect(breakfast.items).toHaveLength(2);
    expect(breakfast.items[0]).toMatchObject({ name: "Oats, rolled, dry", quantity: 60, unit: "g", nutrients: { energyKcal: 227.4, fibreG: 6.06 } });
    expect(breakfast.sources).toBe("import_cronometer");
    // The soup has no caffeine figure and the file does not make it zero.
    expect(lunch.items[0].nutrients.caffeineMg).toBeUndefined();
    expect(lunch.items[0].nutrients.sodiumMg).toBe(1140);
    // A line with energy only is imported as it is: no figure is invented, and the rules for logged meals do not refuse it.
    expect(dinner.items).toHaveLength(1);
    expect(dinner.items[0].nutrients).toEqual({ energyKcal: 520 });
    expect(dinner.totals.proteinG).toBeUndefined();
  });

  it("skips what is already there when the same file is sent again, also after a change of time zone", async () => {
    const { call, api, userId } = await assistant("resend@example.com");
    const first = await call<any>("import_meals", { csv: SERVINGS });
    expect(first.imported).toBe(3);
    const again = await call<any>("import_meals", { csv: SERVINGS });
    expect(again).toMatchObject({ saved: false, imported: 0, alreadyImported: 3 });
    expect(again.changeId).toBeUndefined();
    expect(again.rows.filter((row: any) => row.status === "already_imported")).toHaveLength(3);
    expect(again.rows[0].id).toMatch(/^[0-9a-f-]{36}$/);

    // The same wall-clock times now mean other instants; the meals are still recognised.
    await api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: "America/Los_Angeles" }) });
    const moved = await t.connectAssistant(api);
    expect(await moved.call<any>("preview_meal_import", { csv: SERVINGS })).toMatchObject({ wouldImport: 0, alreadyImported: 3 });
    expect(await moved.call<any>("import_meals", { csv: SERVINGS })).toMatchObject({ imported: 0, alreadyImported: 3 });
    expect((await t.db.select().from(events).where(eq(events.userId, userId))).filter((event) => event.category === "meal")).toHaveLength(3);
  });

  it("takes a whole import back with one undo, and the file can be imported again afterwards", async () => {
    const { call, userId } = await assistant("undo@example.com");
    await call("log_meal", { at: "2026-03-02T09:00", items: [{ name: "Apple", energyKcal: 80, proteinG: 0.4, carbsG: 21, fatG: 0.2 }] });
    const before = await call<any>("list_meals", { from: "2026-03-02", to: "2026-03-03", detail: "full" });
    const imported = await call<any>("import_meals", { csv: SERVINGS });
    expect((await call<any>("list_meals", { from: "2026-03-02", to: "2026-03-03" })).meals).toHaveLength(4);

    const changes = await call<any>("list_changes", {});
    const change = changes.changes.find((entry: any) => entry.id === imported.changeId);
    expect(change).toMatchObject({ tool: "import_meals", entityType: "meal_import" });
    expect(JSON.stringify(change).length).toBeLessThan(600);

    await call("undo_change", { changeId: imported.changeId });
    // Exactly the state from before the import: the meal logged by hand is untouched.
    expect(await call<any>("list_meals", { from: "2026-03-02", to: "2026-03-03", detail: "full" })).toEqual(before);
    const [record] = await t.db.select().from(mealImports).where(eq(mealImports.userId, userId));
    expect(record!.undoneAt).not.toBeNull();
    await expect(call("undo_change", { changeId: imported.changeId })).rejects.toThrow();
    await expect(call("import_meals", { csv: SERVINGS, importId: imported.importId })).rejects.toThrow(/was undone/);

    const second = await call<any>("import_meals", { csv: SERVINGS });
    expect(second).toMatchObject({ imported: 3, alreadyImported: 0 });
    expect(second.importId).not.toBe(imported.importId);
    expect((await call<any>("list_meals", { from: "2026-03-02", to: "2026-03-03" })).meals).toHaveLength(4);
  });

  it("checks every meal on its own when meals are sent directly, and reports each one", async () => {
    const { call } = await assistant("rows@example.com");
    const meals = [
      { line: 2, date: "2026-04-01", time: "08:05", mealType: "breakfast", items: [{ name: "Overnight oats", quantity: 350, unit: "g", energyKcal: 410, proteinG: 24 }] },
      { line: 3, date: "2026-02-30", items: [{ name: "No such day", energyKcal: 100 }] },
      { line: 4, date: "2026-04-01", items: [{ name: "Too much", energyKcal: 9_000_000 }] },
      { line: 5, date: "2026-04-01", mealType: "brunch", items: [{ name: "Eggs", energyKcal: 200 }] },
      { line: 6, date: "2026-04-02", name: "Day total", totalsOnly: true, items: [{ name: "Day total", energyKcal: 2100, sugarG: 40, addedSugarG: 60 }] },
      { line: 7, date: "2026-04-02", items: [{ name: "Soup", energyKcal: 250 }] },
      // The same meal twice in one call: both are kept, as both are in the source.
      { line: 8, date: "2026-04-02", items: [{ name: "Soup", energyKcal: 250 }] },
    ];
    const preview = await call<any>("preview_meal_import", { meals, app: "macrofactor" });
    expect(preview).toMatchObject({ usable: true, app: "macrofactor", wouldImport: 3, mealsWithProblems: 4 });

    await expect(call("import_meals", { meals, app: "macrofactor", expectedCount: 8 })).rejects.toThrow(/expectedCount is 8 but 7 meals/);
    await expect(call("import_meals", { meals, app: "macrofactor", expectedEnergyKcal: 5000 })).rejects.toThrow(/add up to/);
    const stopped = await call<any>("import_meals", { meals, app: "macrofactor", onProblem: "stop" });
    expect(stopped).toMatchObject({ saved: false, imported: 0, notSaved: 3, failed: 4 });
    expect(stopped.notes[0]).toMatch(/Nothing was saved/);

    const result = await call<any>("import_meals", { meals, app: "macrofactor", expectedCount: 7 });
    expect(result).toMatchObject({ saved: true, imported: 3, failed: 4, source: "import_macrofactor" });
    expect(result.rows.map((row: any) => [row.line, row.status])).toEqual([[2, "imported"], [3, "failed"], [4, "failed"], [5, "failed"], [6, "failed"], [7, "imported"], [8, "imported"]]);
    expect(result.rows[1].problem).toMatch(/2026-02-30/);
    expect(result.rows[3].problem).toMatch(/brunch/);
    expect(result.rows[4].problem).toMatch(/[Aa]dded sugar/);
    // A meal without a time sits at noon on its day.
    const listed = await call<any>("list_meals", { from: "2026-04-01", to: "2026-04-02", detail: "full" });
    expect(listed.meals.map((meal: any) => meal.localTime)).toEqual(["2026-04-01T08:05", "2026-04-02T12:00", "2026-04-02T12:00"]);
    expect(listed.meals[0].sources).toBe("import_macrofactor");

    const resent = await call<any>("import_meals", { meals, app: "macrofactor" });
    expect(resent).toMatchObject({ imported: 0, alreadyImported: 3, failed: 4 });
    await expect(call("import_meals", { meals: [], app: "other" })).rejects.toThrow(/1 to/);
    await expect(call("import_meals", { meals: Array.from({ length: IMPORT_MEALS_PER_CALL + 1 }, () => meals[0]) })).rejects.toThrow(/1 to/);
    await expect(call("import_meals", { meals, csv: SERVINGS })).rejects.toThrow(/either csv/);
  });

  it("keeps several calls together as one import with one change to undo", async () => {
    const { call, userId } = await assistant("parts@example.com");
    const day = (date: string) => ({ line: 2, date, mealType: "lunch", items: [{ name: "Pasta", energyKcal: 600 }] });
    const first = await call<any>("import_meals", { meals: [day("2026-05-01"), day("2026-05-02")], app: "loseit" });
    const second = await call<any>("import_meals", { meals: [day("2026-05-03")], importId: first.importId });
    expect(second).toMatchObject({ imported: 1, importId: first.importId, changeId: first.changeId, app: "loseit", source: "import_loseit" });
    const [record] = await t.db.select().from(mealImports).where(eq(mealImports.userId, userId));
    expect(record).toMatchObject({ app: "loseit", meals: 3 });
    expect(await t.db.select().from(mealImportMeals).where(eq(mealImportMeals.importId, first.importId))).toHaveLength(3);
    const audited = (await t.db.select().from(auditLog).where(eq(auditLog.userId, userId))).filter((row) => row.entityType === "meal_import");
    expect(audited).toHaveLength(1);
    expect(audited[0]!.after).toEqual({ app: "loseit", meals: 3 });

    await expect(call("import_meals", { meals: [day("2026-05-04")], importId: "00000000-0000-4000-8000-000000000000" })).rejects.toThrow(/No import with that importId/);
    await call("undo_change", { changeId: first.changeId });
    expect((await call<any>("list_meals", { from: "2026-05-01", to: "2026-05-03" })).meals).toHaveLength(0);
  });

  it("leaves a meal deleted that the user deleted after an earlier import", async () => {
    const { call } = await assistant("deleted@example.com");
    await call("import_meals", { csv: SUMMARY });
    const listed = await call<any>("list_meals", { from: "2026-03-02", to: "2026-03-02", detail: "full" });
    expect(listed.meals).toHaveLength(2);
    // A summary export has no food names: each meal holds its totals.
    expect(listed.meals[0]).toMatchObject({ mealType: "breakfast", totals: { energyKcal: 412, sodiumMg: 310 } });
    expect(listed.meals[0].totals.fibreG).toBeUndefined();
    await call("delete_meal", { id: listed.meals[1].id });
    expect(await call<any>("preview_meal_import", { csv: SUMMARY })).toMatchObject({ wouldImport: 0, alreadyImported: 1, deletedEarlier: 1 });
    const again = await call<any>("import_meals", { csv: SUMMARY });
    expect(again).toMatchObject({ imported: 0, alreadyImported: 1, deletedEarlier: 1 });
    expect((await call<any>("list_meals", { from: "2026-03-02", to: "2026-03-02" })).meals).toHaveLength(1);
  });

  it("refuses to guess the order of day and month, and reads the file once told", async () => {
    const { call } = await assistant("dates@example.com");
    const csv = "Date,Name,Calories\n03/04/2026,Porridge,300\n05/06/2026,Soup,250\n";
    const preview = await call<any>("preview_meal_import", { csv });
    expect(preview.settings.dateOrderCertain).toBe(false);
    expect(preview.next).toMatch(/dateOrder/);
    await expect(call("import_meals", { csv })).rejects.toThrow(/day\/month\/year or month\/day\/year/);
    const imported = await call<any>("import_meals", { csv, dateOrder: "dmy", app: "other" });
    expect(imported).toMatchObject({ imported: 2, from: "2026-04-03", to: "2026-06-05", source: "import_other" });
  });

  it("applies a corrected column mapping and energy unit", async () => {
    const { call } = await assistant("mapping@example.com");
    const csv = "When;What;Burn;P\n2026-03-10;Stew;1255,2;30,5\n";
    const preview = await call<any>("preview_meal_import", { csv });
    expect(preview.usable).toBe(false);
    const fixed = { csv, mapping: { date: "When", name: 1, energyKcal: "Burn", proteinG: "P" }, energyUnit: "kJ" };
    expect(await call<any>("preview_meal_import", fixed)).toMatchObject({ usable: true, wouldImport: 1 });
    await call("import_meals", fixed);
    const listed = await call<any>("list_meals", { from: "2026-03-10", to: "2026-03-10", detail: "full" });
    expect(listed.meals[0].items[0]).toMatchObject({ name: "Stew", nutrients: { energyKcal: 300, proteinG: 30.5 } });
  });

  it("needs the user's consent and write access, and refuses text that is not a diary", async () => {
    const without = await assistant("noconsent@example.com", "Europe/Helsinki", ["assistant_access"]);
    await expect(without.call("import_meals", { csv: SUMMARY })).rejects.toThrow(/has not allowed Supabody to store "Nutrition"/);
    const user = await t.createUser("readonly@example.com", [...ALL]);
    const readOnly = await t.connectAssistant(user.api, ["data:read"]);
    await expect(readOnly.call("import_meals", { csv: SUMMARY })).rejects.toThrow();
    expect(await readOnly.call<any>("preview_meal_import", { csv: SUMMARY })).toMatchObject({ wouldImport: 2 });
    await expect(readOnly.call("preview_meal_import", { csv: "PK\u0003\u0004\u0000\u0000\u0000binary" })).rejects.toThrow();
    await expect(readOnly.call("preview_meal_import", { csv: "x".repeat(200_001) })).rejects.toThrow(/in parts/);
  });

  it("tells where to export instead of handing out a link", async () => {
    const { call } = await assistant("where@example.com");
    const told = await call<any>("export_data", {});
    expect(told.where).toMatch(/Privacy and data/);
    expect(JSON.stringify(told)).not.toMatch(/https?:\/\//);
    expect(told.csvFiles["food_diary.csv"]).toBeTruthy();
  });

  it("holds imported figures to the same limits as logged ones", () => {
    for (const key of HEADLINE_KEYS) expect(IMPORT_NUTRIENT_LIMITS[key]).toBe(NUTRIENT_LIMITS[key]);
  });
});
