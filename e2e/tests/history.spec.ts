import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import pg from "pg";
import { noSidewaysScroll, signIn, openMenu } from "./helpers.js";

const SHOTS = "test-results/screens";
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://supabody:supabody@localhost:5437/postgres";
const DB_NAME = process.env.E2E_DATABASE_NAME ?? "supabody_e2e";

const KEYS = ["energyKcal", "proteinG", "carbsG", "fatG", "fibreG", "sugarG", "addedSugarG", "saturatedFatG", "transFatG", "sodiumMg", "caffeineMg", "alcoholG"];
/** All twelve figures of a saved-meal item, the ones not given as null. */
const figures = (given: Record<string, number>) => Object.fromEntries(KEYS.map((key) => [key, given[key] ?? null]));
const daysBefore = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

/**
 * Writes a few weeks of meals, water, goals, saved meals and an own food into the
 * database, in the shape the assistant's tools store them. The web app cannot enter them.
 */
async function seedHistory(userId: string, today: string) {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB_NAME}`;
  const db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  try {
    const source = await db.query("insert into data_sources (user_id, provider, key) values ($1, 'assistant', 'default') returning id", [userId]);
    const sourceId = source.rows[0].id as string;
    const event = async (category: string, date: string, time: string, name: string | null) => {
      const row = await db.query(
        "insert into events (user_id, data_source_id, external_id, category, name, start_at, end_at, utc_offset_seconds, time_zone, local_date, entry_method) values ($1, $2, $3, $4, $5, $6, $6, 0, 'UTC', $7, 'assistant') returning id",
        [userId, sourceId, randomUUID(), category, name, `${date}T${time}:00Z`, date],
      );
      return row.rows[0].id as string;
    };
    type Item = { name: string; quantity?: number; unit?: string; kcal: number | null; protein?: number; alcohol?: number };
    const meal = async (date: string, time: string, type: string, name: string | null, items: Item[], options: { itemised?: boolean; note?: string } = {}) => {
      const id = await event("meal", date, time, name);
      await db.query("insert into meal_details (event_id, meal_type, itemised, note) values ($1, $2, $3, $4)", [id, type, options.itemised ?? true, options.note ?? null]);
      for (const [position, item] of items.entries()) {
        await db.query("insert into meal_items (user_id, event_id, position, name, quantity, unit, energy_kcal, protein_g, alcohol_g) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
          userId, id, position, item.name, item.quantity ?? null, item.unit ?? null, item.kcal, item.protein ?? null, item.alcohol ?? null,
        ]);
      }
    };
    const water = async (date: string, ml: number) => {
      const id = await event("hydration", date, "00:02", null);
      await db.query("insert into hydration_details (event_id, volume_ml) values ($1, $2)", [id, ml]);
    };

    await db.query("insert into nutrition_goals (user_id, effective_from, energy_kcal, protein_g, water_ml, sodium_mg, alcohol_g) values ($1, $2, 2400, 100, 2000, 2300, 10)", [userId, daysBefore(today, 200)]);
    // Today: two meals, protein reached, energy inside the budget, water short, sodium not recorded.
    await meal(today, "00:01", "breakfast", "Porridge with banana", [
      { name: "Rolled oats", quantity: 60, unit: "g", kcal: 228, protein: 8 },
      { name: "Banana", quantity: 1, unit: "medium", kcal: 105, protein: 1 },
    ]);
    await meal(today, "00:03", "lunch", "Chicken and rice", [{ name: "Chicken and rice", kcal: 1700, protein: 95, alcohol: 12 }], { itemised: false });
    await water(today, 750);
    // Earlier days, spread over the last weeks; some days have nothing.
    for (const back of [1, 2, 4, 5, 8, 11, 12, 15, 19, 20, 23, 26, 33, 40]) {
      const date = daysBefore(today, back);
      if (back % 4 === 0) await meal(date, "07:30", "breakfast", "Porridge with banana", [{ name: "Porridge with banana", kcal: 330 + back, protein: 9 }], { itemised: false });
      await meal(date, "12:30", "lunch", back === 5 ? null : "Lunch plate", [{ name: back === 5 ? "Lentil soup with porridge bread" : "Lunch plate", quantity: 400, unit: "g", kcal: back === 11 ? null : 1900 + ((back * 137) % 700), protein: 80 + back }]);
      if (back % 3 !== 0) await water(date, 1500 + back * 40);
    }
    await water(daysBefore(today, 3), 900);

    const savedItems = [
      { name: "Rolled oats", quantity: 60, unit: "g", foodSource: null, foodId: null, barcode: null, nutrients: figures({ energyKcal: 228, proteinG: 8, carbsG: 38, fatG: 4 }), otherNutrients: {} },
      { name: "Whole milk", quantity: 200, unit: "ml", foodSource: null, foodId: null, barcode: null, nutrients: figures({ energyKcal: 128, proteinG: 6.6, carbsG: 9.4, fatG: 7.2 }), otherNutrients: {} },
      { name: "Rum raisins", quantity: 15, unit: "g", foodSource: null, foodId: null, barcode: null, nutrients: figures({ energyKcal: 50, proteinG: 0.4, carbsG: 10, fatG: 0, alcoholG: 2 }), otherNutrients: {} },
    ];
    await db.query("insert into saved_meals (user_id, name, meal_type, note, itemised, items) values ($1, 'Usual porridge', 'breakfast', 'Weekday mornings', true, $2)", [userId, JSON.stringify(savedItems)]);
    const whole = [{ name: "Canteen lunch", quantity: null, unit: null, foodSource: null, foodId: null, barcode: null, nutrients: figures({ energyKcal: 700, proteinG: 35, carbsG: 80, fatG: 25 }), otherNutrients: {} }];
    await db.query("insert into saved_meals (user_id, name, itemised, items) values ($1, 'Canteen lunch', false, $2)", [userId, JSON.stringify(whole)]);
    await db.query(
      "insert into user_foods (user_id, name, brand, serving_quantity, serving_unit, energy_kcal, protein_g, carbs_g, fat_g) values ($1, 'Home granola', 'Porridge Co', 45, 'g', 200, 5, 28, 8), ($1, 'Protein bar', null, 1, 'bar', 210, 20, 18, 7)",
      [userId],
    );
  } finally {
    await db.end();
  }
}

test("nutrition history: calendar of logged days, search, saved meals and own foods, all read-only", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `history-${project}@example.com`);
  const account = (await (await page.request.get("/api/account")).json()) as { id: string };
  const { today } = (await (await page.request.get("/api/data/nutrition/day")).json()) as { today: string };
  await seedHistory(account.id, today);

  await openMenu(page, "Nutrition");
  await page.getByRole("navigation", { name: "Nutrition" }).getByRole("link", { name: "History" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "History" })).toBeAttached();
  await expect(page.getByText(/Nothing can be typed in here by hand/)).toBeVisible();

  // The month: every logged day says what was logged and how many goals were met, in counts.
  const days = page.getByRole("region", { name: "Logged days" });
  const monthTitle = new Date(`${today.slice(0, 8)}01T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  await expect(days.getByRole("heading", { level: 2 })).toHaveText(monthTitle);
  await expect(days.getByText(/Meals logged on \d+ of \d+ days? so far\./)).toBeVisible();
  const todayCell = days.locator(".cal-day.today");
  await expect(todayCell).toContainText("today");
  await expect(todayCell).toContainText("2 meals");
  await expect(todayCell).toContainText("2,033 kcal");
  await expect(todayCell).toContainText("750 ml water");
  // Energy inside the budget and protein reached; water still short; sodium has no figure. The alcohol limit is not counted while tracking is off.
  await expect(todayCell).toContainText("2 of 4 goals met so far, 1 not recorded");
  await expect(days.getByRole("button", { name: "Next month" })).toBeDisabled();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-history.png`, fullPage: true });

  await days.getByRole("button", { name: "Previous month" }).click();
  await expect(days.getByRole("heading", { level: 2 })).not.toHaveText(monthTitle);
  await expect(days.getByText(/Meals logged on \d+ of \d+ days\./)).toBeVisible();
  await expect(days.getByText(/Average [\d,]+ kcal over \d+ days with a complete energy figure/)).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/${project}-history-previous-month.png`, fullPage: true });
  await days.getByRole("button", { name: "Today" }).click();
  await expect(days.getByRole("heading", { level: 2 })).toHaveText(monthTitle);

  // The library: saved meals with the portion of each item, own foods with the portion their figures are for.
  const saved = page.getByRole("region", { name: "Saved meals" });
  const porridge = saved.getByRole("listitem").filter({ hasText: "Usual porridge" }).first();
  await expect(porridge).toContainText("One serving: 406 kcal, protein 15 g, carbohydrate 57.4 g, fat 11.2 g");
  await expect(porridge).toContainText("Weekday mornings");
  await porridge.getByText("3 items and their portions").click();
  await expect(porridge).toContainText("Rolled oats, 60 g: 228 kcal");
  await expect(porridge).toContainText("Whole milk, 200 ml: 128 kcal");
  await expect(saved.getByRole("listitem").filter({ hasText: "Canteen lunch" })).toContainText("Saved as a whole meal");
  const foods = page.getByRole("region", { name: "Your foods" });
  await expect(foods.getByRole("row", { name: /Home granola/ })).toContainText("45 g");
  await expect(foods.getByRole("row", { name: /Home granola/ })).toContainText("200 kcal");
  await expect(foods.getByRole("row", { name: /Protein bar/ })).toContainText("1 bar");
  // Alcohol stays out while tracking is off.
  await expect(page.locator("main")).not.toContainText(/alcohol/i);

  // Search: past meals, what was logged more than once, and the library.
  const search = page.getByRole("region", { name: "Search" });
  const box = search.getByLabel("Search meals, saved meals and foods");
  await box.fill("p");
  await expect(search.getByText("Type at least two letters to search.")).toBeVisible();
  await box.fill("porridge");
  await expect(search.getByRole("status")).toContainText(/\d+ logged meals match “porridge”, with 1 saved meal and 1 food of your own\./);
  await expect(search.getByText(/Porridge with banana: \d+ times, last on /)).toBeVisible();
  await expect(search.getByRole("row", { name: /Today/ })).toContainText("333 kcal");
  // A meal without a title is found through its item, and the row says which item matched.
  await expect(search.getByRole("row", { name: /Lentil soup with porridge bread/ }).first()).toBeVisible();
  await expect(search.getByRole("listitem").filter({ hasText: "Usual porridge" })).toContainText("One serving: 406 kcal");
  await expect(search.getByRole("row", { name: /Home granola/ })).toContainText("Porridge Co");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-history-search.png`, fullPage: true });
  await box.fill("zzzz");
  await expect(search.getByRole("status")).toContainText("Nothing matches “zzzz”");

  // Read-only: one search box and its Clear button, the month buttons, and nothing that edits or judges.
  await expect(page.locator("main input, main textarea, main select")).toHaveCount(1);
  await expect(page.locator("main")).not.toContainText(/good day|bad day|well done|should|cheat|healthy/i);

  // A result opens its day in the day view.
  await box.fill("lentil");
  const hit = search.getByRole("row", { name: /Lentil soup/ });
  const dayText = (await hit.getByRole("link").innerText()).trim();
  await hit.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/nutrition/day/${daysBefore(today, 5)}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Nutrition" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Day", exact: true })).toContainText(dayText);
  await expect(page.getByText(/^Today, /)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Lunch" })).toContainText("Lentil soup with porridge bread");

  // So does a day in the calendar.
  await page.getByRole("navigation", { name: "Nutrition" }).getByRole("link", { name: "History" }).click();
  await page.getByRole("region", { name: "Logged days" }).locator(".cal-day.today").getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/nutrition/day/${today}$`));
  await expect(page.getByText(/^Today, /)).toBeVisible();
  await expect(page.getByRole("region", { name: "Porridge with banana" })).toBeVisible();

  // With alcohol tracking switched on in the profile, its figures and its limit appear.
  expect((await page.request.patch("/api/profile", { data: { alcoholTracking: true } })).ok()).toBe(true);
  await page.goto("/nutrition/history");
  await expect(page.getByRole("region", { name: "Saved meals" }).getByRole("listitem").filter({ hasText: "Usual porridge" })).toContainText("alcohol 2 g (0.1 US standard drinks)");
  await expect(page.getByRole("region", { name: "Logged days" }).locator(".cal-day.today")).toContainText("2 of 5 goals met so far, 1 not recorded");
});

test("nutrition history: an account with nothing logged", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `history-empty-${project}@example.com`);
  await page.goto("/nutrition/history");
  await expect(page.getByRole("heading", { level: 2, name: "History" })).toBeAttached();
  await expect(page.getByRole("region", { name: "Logged days" })).toContainText(/No meals logged in /);
  await expect(page.getByRole("region", { name: "Logged days" }).getByRole("link")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Saved meals" })).toContainText("No saved meals yet.");
  await expect(page.getByRole("region", { name: "Your foods" })).toContainText("No foods of your own yet.");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-history-empty.png`, fullPage: true });
});
