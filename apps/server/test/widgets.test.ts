/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WIDGETS, WIDGET_KEYS, WIDGET_META_KEY, WIDGET_MIME_TYPE, type WidgetKey, defaultProfile, widgetUri } from "@supabody/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { plannedMeals } from "../src/db/schema/index.js";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import type { ToolContext } from "../src/mcp/context.js";
import { READ_ONLY_CONNECTION } from "../src/mcp/context.js";
import { WIDGET_WRITE_TOOLS, type WidgetStore, createWidgetStore, widgetToolMeta } from "../src/mcp/widgets.js";
import { startTestApp } from "./harness.js";

/**
 * In-chat widgets on the server side: the bundles are offered as resources, the tools
 * that have a widget say so, and the user's preference switches all of it off.
 *
 * With WRITE_WIDGET_FIXTURES=1 the results of the widget tools are also written to
 * packages/widgets/fixtures, where the widget tests and the browser test read them.
 */

let t: Awaited<ReturnType<typeof startTestApp>>;
const dist = mkdtempSync(path.join(tmpdir(), "supabody-widgets-"));
const today = localDateInZone(new Date(), "UTC");
const CONSENTS = ["activity", "health_metrics", "sleep", "body", "nutrition", "assistant_access"] as const;

/** Which tool shows which widget, and whether the widget may read the tool again. */
const TOOL_WIDGETS: Record<string, { widget: WidgetKey; fromWidget: boolean }> = {
  get_nutrition_summary: { widget: "nutrition-summary", fromWidget: false },
  log_meal: { widget: "meal-logged", fromWidget: false },
  update_meal: { widget: "meal-logged", fromWidget: false },
  confirm_planned_meal: { widget: "meal-logged", fromWidget: false },
  get_meal_plan: { widget: "meal-plan", fromWidget: false },
  plan_meal: { widget: "meal-plan", fromWidget: false },
  get_goal_progress: { widget: "goal-progress", fromWidget: false },
  get_nutrition_trends: { widget: "nutrition-trends", fromWidget: true },
  get_weight_trend: { widget: "weight-trend", fromWidget: true },
  get_nutrition_digest: { widget: "nutrition-digest", fromWidget: true },
  start_meal_import: { widget: "meal-import", fromWidget: false },
  preview_meal_import: { widget: "meal-import", fromWidget: true },
};

beforeAll(async () => {
  for (const key of WIDGET_KEYS) writeFileSync(path.join(dist, `${key}.html`), `<!doctype html><title>${key}</title><div id="root"></div>`);
  t = await startTestApp({ WIDGETS_DIST: dist });
});
afterAll(() => t.stop());

async function assistant(email: string) {
  const user = await t.createUser(email, [...CONSENTS] as any);
  return { ...user, ...(await t.connectAssistant(user.api)) };
}

const porridge = { name: "Porridge with banana", quantity: 350, unit: "g", energyKcal: 420, proteinG: 14, carbsG: 72, fatG: 8, fibreG: 9, sugarG: 18, addedSugarG: 0, saturatedFatG: 2, sodiumMg: 120 };
const coffee = { name: "Coffee with milk", quantity: 250, unit: "ml", energyKcal: 40, proteinG: 2, carbsG: 3, fatG: 2, fibreG: 0, sugarG: 3, addedSugarG: 0, saturatedFatG: 1, sodiumMg: 30, caffeineMg: 95 };

describe("widget resources", () => {
  it("lists every built widget as a ui:// resource and serves its document with a no-network policy", async () => {
    const a = await assistant("widgets-resources@example.com");
    const listed = (await a.client.listResources()).resources;
    for (const key of WIDGET_KEYS) {
      const entry = listed.find((resource) => resource.uri === widgetUri(key));
      expect(entry, key).toMatchObject({ mimeType: WIDGET_MIME_TYPE, title: WIDGETS[key].title });
      const read = await a.client.readResource({ uri: widgetUri(key) });
      const [content] = read.contents as any[];
      expect(content.mimeType).toBe(WIDGET_MIME_TYPE);
      expect(content.text).toContain(`<title>${key}</title>`);
      expect(content._meta.ui).toEqual({ prefersBorder: true, csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } });
      expect(content._meta["openai/widgetCSP"]).toEqual({ connect_domains: [], resource_domains: [] });
    }
  });

  it("offers no widget whose bundle is missing, and leaves its tool as it was", () => {
    const partial = mkdtempSync(path.join(tmpdir(), "supabody-widgets-partial-"));
    writeFileSync(path.join(partial, "goal-progress.html"), "<!doctype html><title>goal-progress</title>");
    const store = createWidgetStore(partial);
    expect(WIDGET_KEYS.filter((key) => store.has(key))).toEqual(["goal-progress"]);
    const ctx = { profile: defaultProfile, widgets: store } as ToolContext;
    expect(widgetToolMeta(ctx, { key: "goal-progress" }, "read")).toMatchObject({ ui: { resourceUri: widgetUri("goal-progress") } });
    // Without its bundle a tool names no widget; it still says that only the model may call it.
    const modelOnly = { ui: { visibility: ["model"] } };
    expect(widgetToolMeta(ctx, { key: "nutrition-trends", callableBy: "model_and_widget" }, "read")).toEqual(modelOnly);
    // No store at all (nothing built): every tool is text-only.
    expect(widgetToolMeta({ profile: defaultProfile } as ToolContext, { key: "goal-progress" }, "read")).toEqual(modelOnly);
    expect(widgetToolMeta(ctx, undefined, "read", { name: "get_overview" })).toEqual(modelOnly);
    // A tool that changes data is never callable from a widget, whatever its definition says.
    expect(widgetToolMeta(ctx, { key: "goal-progress", callableBy: "model_and_widget" }, "write")).toMatchObject({ ui: { visibility: ["model"] }, "openai/widgetAccessible": false });
  });

  it("lets a widget call a write tool only when the tool is on the allow-list, and only while its widget is shown", () => {
    const store: WidgetStore = { has: () => true, read: () => "" };
    const withoutImporter: WidgetStore = { has: (key) => key !== "meal-import", read: () => "" };
    const ctx = { profile: defaultProfile, widgets: store } as ToolContext;
    const open = { ui: { visibility: ["model", "app"] }, "openai/widgetAccessible": true };
    const closed = { ui: { visibility: ["model"] } };
    // The list is exactly this. Adding a name is a decision, not a way to make a test pass.
    expect([...WIDGET_WRITE_TOOLS]).toEqual(["import_meals"]);
    expect(widgetToolMeta(ctx, undefined, "write", { name: "import_meals", calledFrom: "meal-import" })).toEqual(open);
    // Any other write tool stays closed, however it is defined.
    for (const name of ["log_meal", "delete_meal", "undo_change", "import_meals_v2", "IMPORT_MEALS", ""]) {
      expect(widgetToolMeta(ctx, undefined, "write", { name, calledFrom: "meal-import" }), name).toEqual(closed);
      expect(widgetToolMeta(ctx, { key: "meal-logged", callableBy: "model_and_widget" }, "write", { name }), name).toMatchObject({ ui: { visibility: ["model"] }, "openai/widgetAccessible": false });
    }
    // Being on the list is not enough: the definition has to ask for it.
    expect(widgetToolMeta(ctx, undefined, "write", { name: "import_meals" })).toEqual(closed);
    // With widgets off, or the importer's bundle missing, there is no widget to call from.
    expect(widgetToolMeta({ profile: { ...defaultProfile, widgetsEnabled: false }, widgets: store } as ToolContext, undefined, "write", { name: "import_meals", calledFrom: "meal-import" })).toEqual(closed);
    expect(widgetToolMeta({ profile: defaultProfile, widgets: withoutImporter } as ToolContext, undefined, "write", { name: "import_meals", calledFrom: "meal-import" })).toEqual(closed);
    expect(widgetToolMeta({ profile: defaultProfile } as ToolContext, undefined, "write", { name: "import_meals", calledFrom: "meal-import" })).toEqual(closed);
  });
});

describe("tools with a widget", () => {
  it("name their widget for MCP Apps hosts and for ChatGPT, and only read tools can be called from a widget", async () => {
    const a = await assistant("widgets-tools@example.com");
    const tools = (await a.client.listTools()).tools;
    for (const [name, expected] of Object.entries(TOOL_WIDGETS)) {
      const meta = tools.find((tool) => tool.name === name)!._meta as any;
      const uri = widgetUri(expected.widget);
      expect(meta.ui, name).toEqual({ resourceUri: uri, visibility: expected.fromWidget ? ["model", "app"] : ["model"] });
      expect(meta["openai/outputTemplate"], name).toBe(uri);
      expect(meta["openai/widgetAccessible"], name).toBe(expected.fromWidget);
      // What was there before stays.
      expect(meta.securitySchemes[0].type).toBe("oauth2");
    }
    const withWidget = tools.filter((tool) => (tool._meta as any)?.ui?.resourceUri !== undefined).map((tool) => tool.name).sort();
    expect(withWidget).toEqual(Object.keys(TOOL_WIDGETS).sort());
    // Every tool says who may call it: MCP Apps hosts take silence to mean "widgets too".
    for (const tool of tools) expect((tool._meta as any).ui.visibility, tool.name).toContain("model");
    // Of the tools that change data, a widget can call import_meals and no other.
    const writeFromWidget = tools.filter((tool) => tool.annotations?.readOnlyHint === false && ((tool._meta as any).ui.visibility.includes("app") || (tool._meta as any)["openai/widgetAccessible"] === true)).map((tool) => tool.name);
    expect(writeFromWidget).toEqual(["import_meals"]);
    // import_meals shows no widget of its own; it is only reachable from the importer.
    const importMeals = tools.find((tool) => tool.name === "import_meals")!._meta as any;
    expect(importMeals.ui).toEqual({ visibility: ["model", "app"] });
    expect(importMeals["openai/widgetAccessible"]).toBe(true);
    expect(importMeals["openai/outputTemplate"]).toBeUndefined();
    expect(importMeals.securitySchemes[0].scopes).toEqual(["data:write"]);
    // The tools a widget may call at all.
    expect(tools.filter((tool) => (tool._meta as any).ui.visibility.includes("app")).map((tool) => tool.name).sort()).toEqual(["get_nutrition_digest", "get_nutrition_trends", "get_weight_trend", "import_meals", "preview_meal_import"]);
  });

  it("still return text and structured content, and hand the widget its preferences and extra data beside them", async () => {
    const a = await assistant("widgets-results@example.com");
    await a.call("set_nutrition_goals", { energyKcal: 2200, proteinG: 110, sugarG: 60 });
    await a.call("set_preferences", { weightUnit: "lb" });

    const logged = await a.client.callTool({ name: "log_meal", arguments: { mealType: "breakfast", name: "Porridge with banana", items: [porridge] } });
    const structured = logged.structuredContent as any;
    expect(structured.saved).toBe(true);
    expect(JSON.parse((logged.content as any[])[0].text)).toEqual(structured);
    const meta = (logged._meta as any)[WIDGET_META_KEY];
    expect(meta).toMatchObject({ v: 1, widget: "meal-logged", expanded: false, weightUnit: "lb" });
    // The day against the goals goes to the widget only; the model's text does not grow.
    expect(meta.data.goalProgress.energyKcal).toMatchObject({ kind: "budget", goal: 2200, actual: 420, status: "under" });
    expect(meta.data.goalProgress.proteinG).toMatchObject({ kind: "target", goal: 110, actual: 14, status: "to_go", remaining: 96 });
    expect(structured.goalProgress).toBeUndefined();

    await a.call("log_measurement", { metric: "weight", value: 80, at: `${addDays(today, -3)}T07:00` });
    await a.call("log_measurement", { metric: "weight", value: 79.6 });
    const weight = await a.client.callTool({ name: "get_weight_trend", arguments: { range: "30d" } });
    expect((weight.structuredContent as any).series).toBeUndefined();
    const series = (weight._meta as any)[WIDGET_META_KEY].data;
    expect(series.seriesBy).toBe("day");
    expect(series.series.map((point: any) => point.kg)).toEqual([80, 79.6]);
    // Asked for in the result itself, it is not sent twice.
    const asked = await a.client.callTool({ name: "get_weight_trend", arguments: { range: "30d", includeSeries: true } });
    expect((asked.structuredContent as any).series).toHaveLength(2);
    expect((asked._meta as any)[WIDGET_META_KEY].data).toBeUndefined();

    // A tool without a widget carries nothing for one, and a tool error carries no metadata.
    expect((await a.client.callTool({ name: "get_current_time", arguments: {} }))._meta).toBeUndefined();
    const failed = await a.client.callTool({ name: "get_goal_progress", arguments: { date: addDays(today, 5) } });
    expect(failed.isError).toBe(true);
    expect(failed._meta).toBeUndefined();
  });
});

describe("the food diary importer", () => {
  const DIARY = `Date,Meal,Calories,Fat (g),Carbohydrates (g),Protein (g),Alcohol (g)
2026-03-02,Breakfast,412,14.2,52.5,21.3,
2026-03-02,Dinner,655,22,71,38,12
2026-03-03,Lunch,530,,,,
`;
  // What the importer sends: the meals as it read them in the browser, part by part.
  const part = (date: string, kcal: number, line: number) => ({ line, date, mealType: "lunch", totalsOnly: true, items: [{ line, name: "Lunch (MyFitnessPal)", energyKcal: kcal }] });

  it("opens with what the importer has to know, and saves nothing", async () => {
    const a = await assistant("widgets-import-open@example.com");
    const opened = await a.client.callTool({ name: "start_meal_import", arguments: {} });
    const result = opened.structuredContent as any;
    expect(result).toMatchObject({ importer: "open", setup: { blocked: null, alcoholTracking: false, timeZone: "UTC" } });
    expect(result.notes[0]).toMatch(/time zone in Supabody is UTC/);
    expect(result.next).toMatch(/nothing is saved until they confirm/);
    expect((opened._meta as any)[WIDGET_META_KEY]).toMatchObject({ widget: "meal-import" });
    await a.call("set_alcohol_tracking", { enabled: true });
    expect((await a.call<any>("start_meal_import")).setup.alcoholTracking).toBe(true);
    expect(await a.call<any>("list_changes")).not.toMatchObject({ changes: expect.arrayContaining([expect.objectContaining({ tool: "start_meal_import" })]) });
  });

  it("hands the same setup to the importer beside a preview, and not to the model", async () => {
    const a = await assistant("widgets-import-preview@example.com");
    const preview = await a.client.callTool({ name: "preview_meal_import", arguments: { csv: DIARY } });
    expect((preview.structuredContent as any).setup).toBeUndefined();
    expect((preview._meta as any)[WIDGET_META_KEY].data).toEqual({ setup: { blocked: null, alcoholTracking: false, timeZone: "UTC" } });
  });

  it("says in the tool's own words when the connection cannot save, before the user picks a file", async () => {
    const user = await t.createUser("widgets-import-readonly@example.com", [...CONSENTS] as any);
    const readOnly = await t.connectAssistant(user.api, ["data:read", "offline_access"]);
    const opened = await readOnly.call<any>("start_meal_import");
    expect(opened).toMatchObject({ importer: "blocked", setup: { blocked: READ_ONLY_CONNECTION } });
    // The same words import_meals answers with when the importer calls it anyway.
    await expect(readOnly.call("import_meals", { meals: [part("2026-03-02", 500, 2)] })).rejects.toThrow(READ_ONLY_CONNECTION);
    // The check is a read, so it works; nothing was written.
    expect(await readOnly.call<any>("preview_meal_import", { meals: [part("2026-03-02", 500, 2)] })).toMatchObject({ wouldImport: 1 });

    const noStorage = await t.createUser("widgets-import-noconsent@example.com", ["assistant_access"] as any);
    const connected = await t.connectAssistant(noStorage.api);
    const blocked = await connected.call<any>("start_meal_import");
    expect(blocked.importer).toBe("blocked");
    expect(blocked.setup.blocked).toMatch(/has not allowed Supabody to store "Nutrition" data/);
    await expect(connected.call("import_meals", { meals: [part("2026-03-02", 500, 2)] })).rejects.toThrow(blocked.setup.blocked);
  });

  it("takes the importer's calls: a check per part, then the parts as one import that one undo takes back", async () => {
    const a = await assistant("widgets-import-flow@example.com");
    const first = [part("2026-03-02", 500, 2), part("2026-03-03", 610, 3)];
    const second = [part("2026-03-04", 480, 4), { ...part("2026-03-05", 700, 5), date: "2026-02-30" }];
    expect(await a.call<any>("preview_meal_import", { meals: first, app: "myfitnesspal" })).toMatchObject({ wouldImport: 2, alreadyImported: 0 });
    const one = await a.call<any>("import_meals", { meals: first, app: "myfitnesspal", expectedCount: 2 });
    expect(one).toMatchObject({ saved: true, imported: 2, failed: 0 });
    const two = await a.call<any>("import_meals", { meals: second, app: "myfitnesspal", expectedCount: 2, importId: one.importId });
    expect(two).toMatchObject({ imported: 1, failed: 1, importId: one.importId, changeId: one.changeId });
    expect(two.rows).toEqual([expect.objectContaining({ line: 4, status: "imported" }), expect.objectContaining({ line: 5, status: "failed" })]);
    // A part that is sent again writes nothing twice.
    expect(await a.call<any>("import_meals", { meals: first, app: "myfitnesspal", expectedCount: 2, importId: one.importId })).toMatchObject({ imported: 0, alreadyImported: 2 });
    expect(await a.call<any>("preview_meal_import", { meals: first, app: "myfitnesspal" })).toMatchObject({ wouldImport: 0, alreadyImported: 2 });
    await a.call("undo_change", { changeId: one.changeId });
    expect(await a.call<any>("preview_meal_import", { meals: [...first, second[0]], app: "myfitnesspal" })).toMatchObject({ alreadyImported: 0 });
  });
});

describe("the widget display preference", () => {
  it("is on by default, switches every widget off through set_preferences, and comes back with undo", async () => {
    const a = await assistant("widgets-off@example.com");
    expect((await (await a.api("/api/profile")).json()) as any).toMatchObject({ widgetsEnabled: true, widgetsExpanded: false });

    const off = await a.call<any>("set_preferences", { widgets: false });
    expect(off).toMatchObject({ saved: true, widgets: { shown: false, openExpanded: false } });
    expect(off.widgetsNote).toContain("new conversations");
    const tools = (await a.client.listTools()).tools;
    for (const name of Object.keys(TOOL_WIDGETS)) {
      const meta = tools.find((tool) => tool.name === name)!._meta as any;
      expect(meta.ui, name).toEqual({ visibility: ["model"] });
      expect(meta["openai/outputTemplate"], name).toBeUndefined();
      expect(meta.securitySchemes, name).toHaveLength(1);
    }
    // With no widget shown, nothing is left for a widget to call, the import included.
    expect(tools.filter((tool) => (tool._meta as any).ui.visibility.includes("app") || (tool._meta as any)["openai/widgetAccessible"] !== undefined).map((tool) => tool.name)).toEqual([]);
    expect(await a.call<any>("start_meal_import")).toMatchObject({ importer: "not_shown" });
    // The tool answers as before, without anything for a widget.
    const progress = await a.client.callTool({ name: "get_goal_progress", arguments: {} });
    expect((progress.structuredContent as any).date).toBe(today);
    expect((progress.content as any[])[0].text).toContain(today);
    expect(progress._meta).toBeUndefined();

    await a.call("undo_change", { changeId: off.changeId });
    expect((await (await a.api("/api/profile")).json()) as any).toMatchObject({ widgetsEnabled: true });
    expect(((await a.client.listTools()).tools.find((tool) => tool.name === "get_goal_progress")!._meta as any).ui.resourceUri).toBe(widgetUri("goal-progress"));
  });

  it("opens widgets expanded when asked, from the assistant or from the profile page", async () => {
    const a = await assistant("widgets-expanded@example.com");
    expect(await a.call<any>("set_preferences", { widgetsExpanded: true })).toMatchObject({ widgets: { shown: true, openExpanded: true } });
    const progress = await a.client.callTool({ name: "get_goal_progress", arguments: {} });
    expect((progress._meta as any)[WIDGET_META_KEY]).toEqual({ v: 1, widget: "goal-progress", expanded: true, weightUnit: "kg" });

    const patched = await a.api("/api/profile", { method: "PATCH", body: JSON.stringify({ widgetsEnabled: false, widgetsExpanded: false }) });
    expect((await patched.json()) as any).toMatchObject({ widgetsEnabled: false, widgetsExpanded: false });
    expect((await a.client.callTool({ name: "get_goal_progress", arguments: {} }))._meta).toBeUndefined();
    await expect(a.call("set_preferences", {})).rejects.toThrow(/widgets or widgetsExpanded/);
  });
});

/* ---------- fixtures for the widget package ---------- */

describe.runIf(process.env.WRITE_IMPORT_FIXTURES === "1")("importer fixtures", () => {
  it("writes the results the importer is tested with", async () => {
    const out = path.resolve("../../packages/widgets/fixtures");
    const save = (name: string, result: any) => writeFileSync(path.join(out, `${name}.json`), `${JSON.stringify({ structuredContent: result.structuredContent, _meta: result._meta, isError: result.isError, content: result.isError ? result.content : undefined }, null, 1)}\n`);
    const a = await assistant("widgets-import-fixtures@example.com");
    const tool = (name: string, args: Record<string, unknown> = {}) => a.client.callTool({ name, arguments: args });
    const meal = (date: string, time: string, mealType: string, kcal: number | null, line: number) => ({ line, date, time, mealType, totalsOnly: true, items: [{ line, name: `${mealType} (MyFitnessPal)`, ...(kcal === null ? {} : { energyKcal: kcal, proteinG: 20 }) }] });
    const meals = [meal("2026-03-02", "07:30", "breakfast", 412, 2), meal("2026-03-02", "12:40", "lunch", 655, 3), meal("2026-03-03", "19:05", "dinner", null, 4), { ...meal("2026-03-04", "08:00", "breakfast", 300, 5), date: "2026-02-30" }];
    save("meal-import-start", await tool("start_meal_import"));
    save("meal-import-check", await tool("preview_meal_import", { meals, app: "myfitnesspal" }));
    save("meal-import-result", await tool("import_meals", { meals, app: "myfitnesspal", expectedCount: meals.length }));
    save("meal-import-check-again", await tool("preview_meal_import", { meals, app: "myfitnesspal" }));
    save("meal-import-preview-csv", await tool("preview_meal_import", { csv: "Date,Meal,Calories,Protein (g)\n2026-03-10,Breakfast,400,20\n2026-03-10,Lunch,600,35\n" }));

    const user = await t.createUser("widgets-import-fixtures-readonly@example.com", [...CONSENTS] as any);
    const readOnly = await t.connectAssistant(user.api, ["data:read", "offline_access"]);
    save("meal-import-start-blocked", await readOnly.client.callTool({ name: "start_meal_import", arguments: {} }));
    save("meal-import-refused", await readOnly.client.callTool({ name: "import_meals", arguments: { meals } }));
  }, 120_000);
});

describe.runIf(process.env.WRITE_WIDGET_FIXTURES === "1")("widget fixtures", () => {
  it("writes the results the widgets are tested with", async () => {
    const out = path.resolve("../../packages/widgets/fixtures");
    mkdirSync(out, { recursive: true });
    const save = (name: string, result: any) => writeFileSync(path.join(out, `${name}.json`), `${JSON.stringify({ structuredContent: result.structuredContent, _meta: result._meta }, null, 1)}\n`);
    const a = await assistant("widgets-fixtures@example.com");
    const tool = (name: string, args: Record<string, unknown> = {}) => a.client.callTool({ name, arguments: args });

    await a.call("set_nutrition_goals", { effectiveFrom: addDays(today, -60), energyKcal: 2200, proteinG: 110, fibreG: 30, waterMl: 2000, sugarG: 60, sodiumMg: 2300, caffeineMg: 300, targetWeightKg: 76 });
    for (let back = 40; back >= 1; back -= 1) {
      const date = addDays(today, -back);
      // A few days with nothing logged, so the gaps show.
      if (back % 9 === 4) continue;
      const scale = 0.8 + ((back * 7) % 10) / 20;
      const lunch = { name: "Chicken, rice and vegetables", quantity: Math.round(450 * scale), unit: "g", energyKcal: Math.round(720 * scale), proteinG: Math.round(48 * scale), carbsG: Math.round(78 * scale), fatG: Math.round(20 * scale), fibreG: 8, sugarG: 9, addedSugarG: 2, saturatedFatG: 5, sodiumMg: Math.round(900 * scale) };
      // Every fifth dinner comes without fibre and sodium figures: those days do not count for them.
      const dinner = back % 5 === 0
        ? { name: "Pizza", energyKcal: Math.round(950 * scale), proteinG: 38, carbsG: 110, fatG: 36 }
        : { name: "Salmon with potatoes", quantity: 400, unit: "g", energyKcal: Math.round(680 * scale), proteinG: 42, carbsG: 55, fatG: 30, fibreG: 7, sugarG: 6, addedSugarG: 0, saturatedFatG: 6, sodiumMg: 700 };
      await a.call("log_meal", { at: `${date}T07:40`, mealType: "breakfast", name: "Porridge with banana", items: [porridge, coffee] });
      await a.call("log_meal", { at: `${date}T12:30`, mealType: "lunch", name: lunch.name, items: [lunch] });
      await a.call("log_meal", { at: `${date}T19:10`, mealType: "dinner", name: dinner.name, items: [dinner] });
      if (back % 3 !== 0) await a.call("log_water", { at: `${date}T15:00`, volumeMl: 1200 + (back % 4) * 300 });
      if (back % 2 === 0) await a.call("log_measurement", { metric: "weight", value: Number((78.2 + back * 0.05 + ((back * 3) % 5) * 0.12).toFixed(1)), at: `${date}T07:00` });
    }
    await a.call("log_measurement", { metric: "weight", value: 78.3 });
    await a.call("log_water", { volumeMl: 500 });

    const logged = await tool("log_meal", { mealType: "breakfast", name: "Porridge with banana", items: [porridge, coffee] });
    save("meal-logged", logged);
    save("goal-progress", await tool("get_goal_progress"));
    save("nutrition-summary-day", await tool("get_nutrition_summary", { from: today, to: today }));
    save("nutrition-summary-range", await tool("get_nutrition_summary", { from: addDays(today, -13), to: today }));
    save("nutrition-trends", await tool("get_nutrition_trends", { groupBy: "week", count: 6 }));
    save("weight-trend", await tool("get_weight_trend", { range: "90d" }));
    save("nutrition-digest-day", await tool("get_nutrition_digest", { period: "yesterday" }));
    save("nutrition-digest-range", await tool("get_nutrition_digest", { period: "last_7_days" }));
    const planned = await tool("plan_meal", {
      meals: [
        { plannedFor: `${today}T19:00`, mealType: "dinner", name: "Salmon with potatoes", items: [{ name: "Salmon with potatoes", quantity: 400, unit: "g", energyKcal: 680, proteinG: 42, carbsG: 55, fatG: 30, fibreG: 7, sugarG: 6, addedSugarG: 0, saturatedFatG: 6, sodiumMg: 700 }] },
        { plannedFor: addDays(today, 1), mealType: "lunch", name: "Chicken, rice and vegetables", totals: { energyKcal: 720, proteinG: 48, carbsG: 78, fatG: 20 } },
        { plannedFor: addDays(today, 2), name: "Pasta", totals: { energyKcal: 800, proteinG: 25, carbsG: 130, fatG: 15 } },
      ],
    });
    save("meal-plan-planned", planned);
    // The third plan's day has passed without it being logged.
    await t.db.update(plannedMeals).set({ plannedDate: addDays(today, -2) }).where(eq(plannedMeals.id, (planned.structuredContent as any).plannedIds[2]));
    save("meal-plan", await tool("get_meal_plan"));

    // The same views for someone who has logged nothing and set no goals.
    const empty = await assistant("widgets-fixtures-empty@example.com");
    const bare = (name: string, args: Record<string, unknown> = {}) => empty.client.callTool({ name, arguments: args });
    save("empty-goal-progress", await bare("get_goal_progress"));
    save("empty-nutrition-summary", await bare("get_nutrition_summary", { from: today, to: today }));
    save("empty-nutrition-trends", await bare("get_nutrition_trends"));
    save("empty-weight-trend", await bare("get_weight_trend"));
    save("empty-nutrition-digest", await bare("get_nutrition_digest"));
    save("empty-meal-plan", await bare("get_meal_plan"));
    save("meal-logged-no-goals", await bare("log_meal", { name: "Sandwich", totals: { energyKcal: 430 } }));
  }, 120_000);
});
