import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { type FrameLocator, type Page, expect, test } from "@playwright/test";
import { signIn, openSettings } from "./helpers.js";

/**
 * The in-chat widgets, as built: each bundle is loaded into a stand-in for an assistant
 * (a page that frames the widget in a sandbox and speaks the MCP Apps protocol to it),
 * given a recorded tool result, and checked in light and dark at desktop and phone width.
 * The stand-in is strict the way real hosts are: it answers only a well-formed hello,
 * holds the result back until the widget says it is ready, and starts the frame short,
 * growing it only when the widget reports its size.
 */

const SHOTS = "test-results/screens";
const DIST = path.resolve("../packages/widgets/dist");
const FIXTURES = path.resolve("../packages/widgets/fixtures");

type Result = { structuredContent?: unknown; _meta?: Record<string, unknown>; isError?: boolean; content?: unknown[] };
const fixture = (name: string): Result => JSON.parse(readFileSync(path.join(FIXTURES, `${name}.json`), "utf8")) as Result;
const bundle = (key: string): string => {
  const file = path.join(DIST, `${key}.html`);
  if (!existsSync(file)) throw new Error("Build the widgets first: run `pnpm build` in the repository root.");
  return readFileSync(file, "utf8");
};

interface HostOptions {
  theme: "light" | "dark";
  result: Result;
  /** Answers to tool calls the widget makes, by tool name; a list is given out one per call, the last one again after that. Absent: the host does not relay tool calls. */
  replies?: Record<string, Result | Result[]>;
  /** The arguments of the tool call, as a host passes them on before the result. */
  input?: Record<string, unknown>;
  /** How long the host takes to answer a tool, by tool name, in milliseconds. */
  delays?: Record<string, number>;
  /** True for a host that takes notes for the model from the widget. */
  takesNotes?: boolean;
}

/** Shows a widget bundle the way an MCP Apps host does. Returns the widget's frame. */
async function openInHost(page: Page, html: string, options: HostOptions): Promise<FrameLocator> {
  const background = options.theme === "dark" ? "#141516" : "#f7f7f5";
  await page.setContent(`<!doctype html><html><body style="margin:0;padding:12px;background:${background}"><iframe id="widget" title="widget" sandbox="allow-scripts" style="width:100%;height:120px;border:0;display:block"></iframe></body></html>`);
  await page.evaluate(
    ({ html, options }) => {
      const frame = document.getElementById("widget") as HTMLIFrameElement;
      const state = { calls: [] as unknown[], sizes: 0, malformed: [] as unknown[], notes: [] as unknown[], answered: {} as Record<string, number> };
      (window as unknown as { hostState: typeof state }).hostState = state;
      window.addEventListener("message", (event) => {
        if (event.source !== frame.contentWindow) return;
        const message = event.data as { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown> };
        const send = (body: Record<string, unknown>) => frame.contentWindow!.postMessage({ jsonrpc: "2.0", ...body }, "*");
        if (message.jsonrpc !== "2.0") return void state.malformed.push(message);
        if (message.method === "ui/initialize") {
          const params = message.params ?? {};
          const appInfo = params.appInfo as { name?: unknown; version?: unknown } | undefined;
          if (typeof params.protocolVersion !== "string" || typeof appInfo?.name !== "string" || typeof appInfo.version !== "string" || typeof params.appCapabilities !== "object") return void state.malformed.push(message);
          send({ id: message.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "stand-in host", version: "1.0.0" }, hostCapabilities: { ...(options.replies ? { serverTools: {} } : {}), ...(options.takesNotes ? { updateModelContext: { text: {} } } : {}) }, hostContext: { theme: options.theme, toolInfo: { tool: { name: "test" } } } } });
        } else if (message.method === "ui/notifications/initialized") {
          send({ method: "ui/notifications/tool-input", params: { arguments: options.input ?? {} } });
          send({ method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "{}" }], ...options.result } });
        } else if (message.method === "ui/notifications/size-changed") {
          state.sizes += 1;
          frame.style.height = `${(message.params as { height: number }).height}px`;
        } else if (message.method === "tools/call") {
          state.calls.push(message.params);
          const name = (message.params as { name: string }).name;
          const given = options.replies?.[name];
          const turn = state.answered[name] ?? 0;
          state.answered[name] = turn + 1;
          const reply = Array.isArray(given) ? given[Math.min(turn, given.length - 1)] : given;
          const answer = reply ? { id: message.id, result: { content: [{ type: "text", text: "{}" }], ...reply } } : { id: message.id, error: { code: -32000, message: "not allowed" } };
          const wait = options.delays?.[name] ?? 0;
          if (wait > 0) setTimeout(() => send(answer), wait);
          else send(answer);
        } else if (message.method === "ui/update-model-context") {
          state.notes.push(message.params);
          send(options.takesNotes ? { id: message.id, result: {} } : { id: message.id, error: { code: -32601, message: "not offered" } });
        }
      });
      frame.srcdoc = html;
    },
    { html, options },
  );
  return page.frameLocator("#widget");
}

const hostState = (page: Page) => page.evaluate(() => (window as unknown as { hostState: { calls: Array<{ name: string; arguments: Record<string, unknown> }>; sizes: number; malformed: unknown[]; notes: Array<{ content: Array<{ type: string; text: string }> }> } }).hostState);

/** What every widget must get right inside a host. */
async function checkShown(page: Page, widget: FrameLocator, name: string, theme: "light" | "dark", project: string) {
  await expect(widget.getByRole("heading", { level: 1 })).toBeVisible();
  // The frame started 120px high: the widget reported its height and was given room.
  await expect.poll(async () => (await hostState(page)).sizes).toBeGreaterThan(0);
  const inside = await widget.locator("body").evaluate((body) => ({
    background: getComputedStyle(body).backgroundColor,
    sideways: document.documentElement.scrollWidth > window.innerWidth,
  }));
  expect(inside.sideways, "no sideways scrolling inside the widget").toBe(false);
  await expect.poll(async () => widget.locator("body").evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1), { message: "the frame fits the widget" }).toBe(true);
  // Light and dark follow the host, not the browser.
  const [red] = inside.background.match(/\d+/g)!.map(Number);
  expect(theme === "dark" ? red! < 80 : red! > 200, `${theme} background, got ${inside.background}`).toBe(true);
  expect((await hostState(page)).malformed).toEqual([]);
  await page.screenshot({ path: `${SHOTS}/${project}-widget-${name}-${theme}.png`, fullPage: true });
}

const CASES: Array<{ key: string; name: string; fixture: string; heading: string; text: string | RegExp }> = [
  { key: "nutrition-summary", name: "nutrition-summary-day", fixture: "nutrition-summary-day", heading: "Nutrition", text: "460 kcal" },
  { key: "nutrition-summary", name: "nutrition-summary-range", fixture: "nutrition-summary-range", heading: "Nutrition", text: "Average energy per day" },
  { key: "meal-logged", name: "meal-logged", fixture: "meal-logged", heading: "Meal saved", text: "Porridge with banana" },
  { key: "meal-logged", name: "meal-logged-no-goals", fixture: "meal-logged-no-goals", heading: "Meal saved", text: "The day so far" },
  { key: "goal-progress", name: "goal-progress", fixture: "goal-progress", heading: "Goals", text: "1,740 kcal left" },
  { key: "goal-progress", name: "goal-progress-empty", fixture: "empty-goal-progress", heading: "Goals", text: "No nutrition goals applied on this day." },
  { key: "nutrition-trends", name: "nutrition-trends", fixture: "nutrition-trends", heading: "Nutrition trends", text: "Average per day" },
  { key: "nutrition-trends", name: "nutrition-trends-empty", fixture: "empty-nutrition-trends", heading: "Nutrition trends", text: "Nothing is logged in the 30 days up to this date." },
  { key: "weight-trend", name: "weight-trend", fixture: "weight-trend", heading: "Weight", text: "78.3 kg" },
  { key: "weight-trend", name: "weight-trend-empty", fixture: "empty-weight-trend", heading: "Weight", text: "No weight readings in this window." },
  { key: "nutrition-digest", name: "nutrition-digest-day", fixture: "nutrition-digest-day", heading: "Nutrition recap", text: "Against your goals" },
  { key: "nutrition-digest", name: "nutrition-digest-range", fixture: "nutrition-digest-range", heading: "Nutrition recap", text: "Average per day against your goals" },
  { key: "meal-import", name: "meal-import-no-relay", fixture: "meal-import-start", heading: "Import a food diary", text: /does not let this view talk to Supabody/ },
  { key: "meal-import", name: "meal-import-blocked", fixture: "meal-import-start-blocked", heading: "Import a food diary", text: "This connection is read-only. To change data, the user needs to reconnect Supabody and allow changes." },
  { key: "meal-plan", name: "meal-plan", fixture: "meal-plan", heading: "Meal plan", text: "Salmon with potatoes" },
  { key: "meal-plan", name: "meal-plan-planned", fixture: "meal-plan-planned", heading: "Meal plan", text: "Planned just now" },
  { key: "meal-plan", name: "meal-plan-empty", fixture: "empty-meal-plan", heading: "Meal plan", text: "Nothing is planned for these days." },
  { key: "nutrition-digest", name: "nutrition-digest-empty", fixture: "empty-nutrition-digest", heading: "Nutrition recap", text: "No meal is logged for this day." },
];

for (const item of CASES) {
  test(`widget ${item.name} renders in a host, light and dark`, async ({ page }, testInfo) => {
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    for (const theme of ["light", "dark"] as const) {
      const widget = await openInHost(page, bundle(item.key), { theme, result: fixture(item.fixture) });
      await expect(widget.getByRole("heading", { level: 1 })).toHaveText(item.heading);
      await expect(widget.getByText(item.text).first()).toBeVisible();
      await checkShown(page, widget, item.name, theme, testInfo.project.name);
    }
    // A widget loads nothing: everything it needs is in its one document.
    expect(requests.filter((url) => /^https?:/.test(url))).toEqual([]);
  });
}

test("details open on request, or from the start when the user prefers that", async ({ page }, testInfo) => {
  const result = fixture("goal-progress");
  let widget = await openInHost(page, bundle("goal-progress"), { theme: "light", result });
  const toggle = widget.getByRole("button", { name: "Show details" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(widget.getByRole("table")).toHaveCount(0);
  // By keyboard, as by pointer.
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(widget.getByRole("button", { name: "Hide details" })).toHaveAttribute("aria-expanded", "true");
  await expect(widget.getByRole("table", { name: "Every goal" })).toBeVisible();
  await expect(widget.getByRole("row", { name: /Sodium/ })).toContainText("Under the limit");

  const meta = structuredClone(result._meta!) as Record<string, { expanded: boolean }>;
  meta["supabody.app/widget"]!.expanded = true;
  widget = await openInHost(page, bundle("goal-progress"), { theme: "dark", result: { ...result, _meta: meta } });
  await expect(widget.getByRole("table", { name: "Every goal" })).toBeVisible();
  await checkShown(page, widget, "goal-progress-expanded", "dark", testInfo.project.name);

  // Without the metadata (a host may drop it) the widget still draws, folded and in kilograms.
  widget = await openInHost(page, bundle("goal-progress"), { theme: "light", result: { structuredContent: result.structuredContent } });
  await expect(widget.getByText("78.3 kg")).toBeVisible();
  await expect(widget.getByRole("button", { name: "Show details" })).toBeVisible();
});

test("the trends widget switches days and nutrient by itself, and reads single days by keyboard", async ({ page }, testInfo) => {
  const widget = await openInHost(page, bundle("nutrition-trends"), { theme: "light", result: fixture("nutrition-trends"), replies: { get_nutrition_trends: fixture("nutrition-trends") } });
  await expect(widget.getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  const chart = widget.getByRole("img", { name: /Energy per day, last 7 days/ });
  await expect(chart).toBeVisible();
  await widget.getByRole("button", { name: "30 days" }).click();
  await expect(widget.getByRole("img", { name: /Energy per day, last 30 days/ })).toBeVisible();
  await widget.getByLabel("Nutrient").selectOption({ label: "Fibre" });
  const fibre = widget.getByRole("img", { name: /Fibre per day, last 30 days/ });
  await expect(fibre).toBeVisible();
  // Days whose fibre total is not whole are gaps, and are named as not recorded.
  await fibre.focus();
  await page.keyboard.press("ArrowRight");
  await expect(widget.locator(".readout")).toContainText(/: (\d+ g|not recorded)$/);
  await widget.getByRole("button", { name: "Show as table" }).click();
  await expect(widget.getByRole("table", { name: /Fibre per day/ }).getByText("not recorded").first()).toBeVisible();
  // No tool was called for any of that.
  expect((await hostState(page)).calls).toEqual([]);
  // Grouped periods came with the result; another grouping is asked for through the host.
  await expect(widget.getByRole("table", { name: "Averages by period: Fibre" })).toBeVisible();
  await widget.getByLabel("Nutrient").selectOption({ label: "Added sugar" });
  await expect(widget.getByRole("table", { name: /Averages by period/ })).toHaveCount(0);
  await expect(widget.getByText(/Averages by period are given for energy, protein/)).toBeVisible();
  await widget.getByLabel("Nutrient").selectOption({ label: "Energy" });
  await expect(widget.getByRole("table", { name: "Averages by period: Energy" })).toContainText("Week of");
  await widget.getByRole("button", { name: "Month" }).click();
  await expect.poll(async () => (await hostState(page)).calls).toEqual([{ name: "get_nutrition_trends", arguments: { to: (fixture("nutrition-trends").structuredContent as { to: string }).to, groupBy: "month" } }]);
  await checkShown(page, widget, "nutrition-trends-open", "light", testInfo.project.name);
});

test("weight and digest read another window through the host, and only when the host allows it", async ({ page }, testInfo) => {
  // A host that does not relay tool calls: no controls that would need one.
  let widget = await openInHost(page, bundle("weight-trend"), { theme: "light", result: fixture("weight-trend") });
  await expect(widget.getByRole("img", { name: /Body weight/ })).toBeVisible();
  await expect(widget.getByRole("group", { name: "Window" })).toHaveCount(0);

  widget = await openInHost(page, bundle("weight-trend"), { theme: "dark", result: fixture("weight-trend"), replies: { get_weight_trend: fixture("empty-weight-trend") } });
  await expect(widget.getByRole("button", { name: "90 days" })).toHaveAttribute("aria-pressed", "true");
  await widget.getByRole("button", { name: "30 days" }).click();
  await expect(widget.getByText("No weight readings in this window.")).toBeVisible();
  expect((await hostState(page)).calls).toEqual([{ name: "get_weight_trend", arguments: { range: "30d", to: (fixture("weight-trend").structuredContent as { to: string }).to, includeSeries: true } }]);

  // Pounds when the user reads weight in pounds.
  const pounds = fixture("weight-trend");
  (pounds._meta!["supabody.app/widget"] as { weightUnit: string }).weightUnit = "lb";
  widget = await openInHost(page, bundle("weight-trend"), { theme: "light", result: pounds });
  await expect(widget.getByText("172.6 lb").first()).toBeVisible();
  await checkShown(page, widget, "weight-trend-lb", "light", testInfo.project.name);

  widget = await openInHost(page, bundle("nutrition-digest"), { theme: "light", result: fixture("nutrition-digest-day"), replies: { get_nutrition_digest: fixture("nutrition-digest-range") } });
  await widget.getByRole("button", { name: "7 days" }).click();
  await expect(widget.getByRole("heading", { name: "Average per day against your goals" })).toBeVisible();
  await expect(widget.getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  expect((await hostState(page)).calls).toEqual([{ name: "get_nutrition_digest", arguments: { period: "last_7_days" } }]);
  // A refused call leaves what was shown and says so.
  widget = await openInHost(page, bundle("nutrition-digest"), { theme: "light", result: fixture("nutrition-digest-day"), replies: {} });
  await widget.getByRole("button", { name: "30 days" }).click();
  await expect(widget.getByRole("alert")).toContainText("Could not load that view");
  await expect(widget.getByRole("heading", { name: "Against your goals" })).toBeVisible();
});

/* ---------- the food diary importer ---------- */

/** A diary whose dates read as well day-first as month-first: 72 days with two meals each, so it goes out in two parts. */
function ambiguousDiary(): string {
  const lines = ["Date,Meal,Calories,Fat (g),Carbohydrates (g),Protein (g)"];
  for (let month = 1; month <= 6; month += 1) {
    for (let day = 1; day <= 12; day += 1) {
      const date = `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/2026`;
      lines.push(`${date},Breakfast,${400 + day},14.2,52.5,21.3`, `${date},Dinner,${650 + month},22,71,`);
    }
  }
  return `${lines.join("\n")}\n`;
}
const IMPORT_ID = "0f6c2a4e-1b7d-4c55-9a51-3f2f6f1f0a11";
const checked = (fresh: number, already: number): Result => ({ structuredContent: { usable: true, app: "myfitnesspal", appName: "MyFitnessPal", wouldImport: fresh, alreadyImported: already, sample: [], notes: [], next: "" } });
const saved = (imported: number, extra: Record<string, unknown> = {}): Result => ({ structuredContent: { saved: true, importId: IMPORT_ID, changeId: 41, app: "myfitnesspal", imported, alreadyImported: 0, failed: 0, rows: [], notes: [], ...extra } });
const pickFile = (widget: FrameLocator, name: string, text: string | Buffer) => widget.locator('input[type="file"]').setInputFiles({ name, mimeType: "text/csv", buffer: typeof text === "string" ? Buffer.from(text) : text });

test("the importer reads a file from the device, waits for the date order, checks it, and imports part by part only when the user confirms", async ({ page }, testInfo) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  for (const theme of ["light", "dark"] as const) {
    const widget = await openInHost(page, bundle("meal-import"), {
      theme,
      result: fixture("meal-import-start"),
      takesNotes: true,
      replies: {
        preview_meal_import: [checked(98, 2), checked(44, 0)],
        import_meals: [saved(98, { alreadyImported: 2, from: "2026-01-01", to: "2026-05-02", rows: [{ line: 2, status: "already_imported" }, { line: 3, status: "already_imported" }] }), saved(43, { failed: 1, from: "2026-05-03", to: "2026-06-12", rows: [{ line: 140, status: "failed", problem: "Supabody could not save this meal. Send it again; meals already imported are skipped." }] })],
      },
    });
    await expect(widget.getByRole("heading", { level: 1 })).toHaveText("Import a food diary");
    await expect(widget.getByText("Nothing is saved until you press the import button.")).toBeVisible();
    await checkShown(page, widget, "meal-import-choose", theme, testInfo.project.name);

    await pickFile(widget, "diary.csv", ambiguousDiary());
    // The file does not say whether 03/04 is March or April: nothing goes on until the user does.
    await expect(widget.getByRole("alert")).toContainText("can be read day first or month first");
    await expect(widget.getByText("File from this device · diary.csv")).toBeVisible();
    await expect(widget.getByText("One of the dates in the file is Fri, 2 Jan 2026 when read day first, and Sun, 1 Feb 2026 when read month first.")).toBeVisible();
    await expect(widget.getByText("MyFitnessPal", { exact: true }).first()).toBeVisible();
    const check = widget.getByRole("button", { name: "Check against Supabody" });
    await expect(check).toBeDisabled();
    await expect(widget.getByText("The first meals, to check")).toHaveCount(0);
    await expect(widget.getByLabel("Read column Calories as")).toHaveValue("energyKcal");
    await checkShown(page, widget, "meal-import-ambiguous", theme, testInfo.project.name);

    // By keyboard, as by pointer.
    await widget.getByRole("button", { name: "Day first" }).focus();
    await page.keyboard.press("Enter");
    await expect(widget.getByRole("button", { name: "Day first" })).toHaveAttribute("aria-pressed", "true");
    await expect(widget.getByRole("alert")).toHaveCount(0);
    await expect(widget.getByText("Thu, 1 Jan 2026 · no time · Breakfast")).toBeVisible();
    await expect(widget.getByText("Protein not recorded").first()).toBeVisible();
    await expect(widget.locator(".stats").getByText("144", { exact: true }).first()).toBeVisible();
    // A column can be read as something else, and back.
    await widget.getByLabel("Read column Fat (g) as").selectOption("saturatedFatG");
    await expect(widget.getByText(/Saturated fat 14 g/).first()).toBeVisible();
    await widget.getByLabel("Read column Fat (g) as").selectOption("fatG");
    await expect(widget.getByText(/Saturated fat/).first()).toBeHidden();
    await checkShown(page, widget, "meal-import-detected", theme, testInfo.project.name);
    // Reading and correcting the file called nothing.
    expect((await hostState(page)).calls).toEqual([]);

    await expect(check).toBeEnabled();
    await check.click();
    await expect(widget.getByRole("heading", { name: "What importing would do" })).toBeVisible();
    await expect(widget.getByText("Nothing is saved yet.")).toBeVisible();
    let calls = (await hostState(page)).calls;
    // The check is a read, per part; no meal was sent to be saved.
    expect(calls.map((call) => call.name)).toEqual(["preview_meal_import", "preview_meal_import"]);
    expect(calls.map((call) => (call.arguments.meals as unknown[]).length)).toEqual([100, 44]);
    await checkShown(page, widget, "meal-import-checked", theme, testInfo.project.name);

    const confirm = widget.getByRole("button", { name: "Import 142 meals" });
    await confirm.focus();
    await page.keyboard.press("Enter");
    await expect(widget.getByRole("heading", { name: "Import finished" })).toBeVisible();
    calls = (await hostState(page)).calls;
    expect(calls.map((call) => call.name)).toEqual(["preview_meal_import", "preview_meal_import", "import_meals", "import_meals"]);
    const [first, second] = calls.slice(2).map((call) => call.arguments as { meals: Array<{ line: number; date: string; mealType?: string; totalsOnly?: boolean; items: Array<Record<string, unknown>> }>; app: string; expectedCount: number; importId?: string });
    // The same parts as the check, cut between days; the import's id is carried from the first answer to the second call.
    expect([first!.meals.length, second!.meals.length]).toEqual([100, 44]);
    expect([first!.expectedCount, second!.expectedCount]).toEqual([100, 44]);
    expect(first!.importId).toBeUndefined();
    expect(second!.importId).toBe(IMPORT_ID);
    expect(first!.app).toBe("myfitnesspal");
    expect(first!.meals.at(-1)!.date).not.toBe(second!.meals[0]!.date);
    // Read day first, as the user chose; the meal type as the file states it; a figure the file lacks is absent, not zero.
    expect(first!.meals[0]).toMatchObject({ line: 2, date: "2026-01-01", mealType: "breakfast", totalsOnly: true, items: [{ energyKcal: 401, fatG: 14.2, carbsG: 52.5, proteinG: 21.3 }] });
    expect(first!.meals[2]).toMatchObject({ date: "2026-01-02" });
    expect(first!.meals[1]!.items[0]).not.toHaveProperty("proteinG");
    expect(JSON.stringify([first, second])).not.toMatch(/alcoholG|null/);

    await expect(widget.locator(".stats")).toContainText("Imported141");
    await expect(widget.locator(".stats")).toContainText("Not saved1");
    await expect(widget.getByText("To take this import back, ask your assistant to undo change 41.")).toBeVisible();
    await expect(widget.getByText("Meals that were not imported (3)")).toBeVisible();
    await expect(widget.getByText("Line 140")).toBeVisible();
    // The model is told the outcome, in words that hold counts and no food.
    const notes = (await hostState(page)).notes;
    expect(notes).toHaveLength(1);
    expect(notes[0]!.content[0]!.text).toContain("141 meals were imported, dated 2026-01-01 to 2026-06-12; 2 were already in Supabody; 1 could not be saved (file lines 140). changeId 41");
    await expect(widget.getByText("Your assistant was told:")).toBeVisible();
    await checkShown(page, widget, "meal-import-done", theme, testInfo.project.name);
  }
  expect(requests.filter((url) => /^https?:/.test(url))).toEqual([]);
});

test("the importer shows the tool's refusal and offers nothing more, can be stopped between parts, and turns away a file that is too large", async ({ page }, testInfo) => {
  // Refused by the tool (a read-only connection that the first answer did not report): its words, nothing to press.
  const refusal = fixture("meal-import-refused");
  let widget = await openInHost(page, bundle("meal-import"), { theme: "light", result: { structuredContent: { importer: "open" } }, replies: { preview_meal_import: checked(100, 0), import_meals: refusal } });
  await pickFile(widget, "diary.csv", ambiguousDiary());
  await widget.getByRole("button", { name: "Month first" }).click();
  await expect(widget.getByText("Sun, 1 Feb 2026 · no time · Breakfast")).toBeVisible();
  await widget.getByRole("button", { name: "Check against Supabody" }).click();
  await widget.getByRole("button", { name: "Import 200 meals" }).click();
  await expect(widget.getByRole("alert")).toHaveText("This connection is read-only. To change data, the user needs to reconnect Supabody and allow changes.");
  await expect(widget.getByText("Nothing was saved.")).toBeVisible();
  await expect(widget.getByRole("button")).toHaveCount(0);
  await expect(widget.locator("input, select")).toHaveCount(0);
  // One call was made and refused; the second part was not sent.
  expect((await hostState(page)).calls.filter((call) => call.name === "import_meals")).toHaveLength(1);
  // The host takes no notes here, so the user is given the words.
  await expect(widget.getByText("This assistant takes no note from this view.")).toBeVisible();
  await checkShown(page, widget, "meal-import-refused", "light", testInfo.project.name);

  // The file the assistant passed is shown without a call being made, and stopping after a part leaves the rest unsent.
  widget = await openInHost(page, bundle("meal-import"), {
    theme: "dark",
    result: fixture("meal-import-preview-csv"),
    input: { csv: ambiguousDiary(), dateOrder: "dmy" },
    takesNotes: true,
    replies: { preview_meal_import: checked(72, 0), import_meals: saved(100) },
    // Held back so that the stop lands while the first part is on its way.
    delays: { import_meals: 600 },
  });
  await expect(widget.getByText("File passed by your assistant")).toBeVisible();
  await expect(widget.getByRole("button", { name: "Day first" })).toHaveAttribute("aria-pressed", "true");
  expect((await hostState(page)).calls).toEqual([]);
  await widget.getByRole("button", { name: "Check against Supabody" }).click();
  await expect(widget.getByRole("button", { name: "Import 144 meals" })).toBeVisible();
  await widget.getByRole("button", { name: "Import 144 meals" }).click();
  await widget.getByRole("button", { name: "Stop after this part" }).click();
  await expect(widget.getByRole("heading", { name: "Import stopped" })).toBeVisible();
  await expect(widget.getByText("1 of 2 parts were sent. What was saved stays saved.")).toBeVisible();
  expect((await hostState(page)).calls.filter((call) => call.name === "import_meals")).toHaveLength(1);
  expect((await hostState(page)).notes[0]!.content[0]!.text).toContain("was stopped by the user after 1 of 2 parts");
  await checkShown(page, widget, "meal-import-stopped", "dark", testInfo.project.name);
  // Going on is the user's choice again, and the second part carries the import's id.
  await widget.getByRole("button", { name: "Continue with part 2 of 2" }).click();
  await expect(widget.getByRole("heading", { name: "Import finished" })).toBeVisible();
  const sent = (await hostState(page)).calls.filter((call) => call.name === "import_meals");
  expect(sent.map((call) => call.arguments.importId)).toEqual([undefined, IMPORT_ID]);

  // Too large to read in a chat: said plainly, with what to do, and nothing is read.
  widget = await openInHost(page, bundle("meal-import"), { theme: "light", result: fixture("meal-import-start"), replies: {} });
  await pickFile(widget, "years.csv", Buffer.alloc(4 * 1024 * 1024 + 10, "a"));
  await expect(widget.getByRole("alert")).toContainText("Split it into parts by date, each starting with the header line");
  await expect(widget.locator('input[type="file"]')).toBeVisible();
  await pickFile(widget, "sheet.xlsx", Buffer.from("PK\u0003\u0004\u0000\u0000binary"));
  await expect(widget.getByRole("alert")).toContainText("This is not a text file.");
  expect((await hostState(page)).calls).toEqual([]);
});

test("a tool error and an unknown result are named, not drawn", async ({ page }) => {
  let widget = await openInHost(page, bundle("goal-progress"), { theme: "light", result: { isError: true, content: [{ type: "text", text: "2027-01-01 is in the future" }] } });
  await expect(widget.getByRole("status")).toContainText("did not return a result");
  widget = await openInHost(page, bundle("goal-progress"), { theme: "light", result: { structuredContent: { something: "else" } } });
  await expect(widget.getByRole("status")).toContainText("cannot be shown here");
});

test("the same bundle draws from ChatGPT's globals when there is no MCP Apps host", async ({ page }, testInfo) => {
  const result = fixture("meal-logged");
  await page.addInitScript((sent) => {
    (window as unknown as { openai: unknown }).openai = { theme: "dark", toolOutput: sent.structuredContent, toolResponseMetadata: sent._meta };
  }, result);
  await page.goto("about:blank");
  await page.setContent(bundle("meal-logged"));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Meal saved");
  await expect(page.getByText("The day so far against your goals")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-widget-meal-logged-chatgpt.png`, fullPage: true });
});

test("the profile page switches widgets off and on", async ({ page }, testInfo) => {
  await signIn(page, `widgets-${testInfo.project.name}@example.com`);
  await openSettings(page, "Profile");
  const show = page.getByLabel("Show cards and charts with nutrition and weight answers");
  await expect(show).toBeChecked();
  await expect(page.getByLabel("Open widgets with their details shown")).not.toBeChecked();
  await show.uncheck();
  await page.getByLabel("Open widgets with their details shown").check();
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByRole("status")).toHaveText("Profile saved.");
  expect(await (await page.request.get("/api/profile")).json()).toMatchObject({ widgetsEnabled: false, widgetsExpanded: true });
  await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-profile-widgets.png`, fullPage: true });
});
