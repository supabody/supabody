import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import pg from "pg";
import { noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://dynadash:dynadash@localhost:5437/postgres";
const DB_NAME = process.env.E2E_DATABASE_NAME ?? "dynadash_e2e";

interface SeedItem {
  name: string;
  quantity?: number;
  unit?: string;
  source?: string;
  kcal: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  fibre?: number;
  sodium?: number;
  alcohol?: number;
  /** Where the figures came from, as the assistant's tools record it for every figure. */
  from?: string;
}

/** The nutrient keys an item has a figure for. */
const columns = (item: SeedItem) =>
  [["energyKcal", item.kcal], ["proteinG", item.protein], ["carbsG", item.carbs], ["fatG", item.fat], ["fibreG", item.fibre], ["sodiumMg", item.sodium], ["alcoholG", item.alcohol]].flatMap(([key, value]) => (value === undefined ? [] : [key as string]));

/**
 * Puts meals, water and targets straight into the database, as the assistant's tools
 * would have stored them. The web app has no way to enter them, which is the point.
 */
async function seedNutrition(userId: string, today: string) {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB_NAME}`;
  const db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  try {
    const source = await db.query("insert into data_sources (user_id, provider, key) values ($1, 'assistant', 'default') returning id", [userId]);
    const sourceId = source.rows[0].id as string;
    const event = async (category: string, date: string, time: string, name: string | null) => {
      const at = `${date}T${time}:00Z`;
      const row = await db.query(
        "insert into events (user_id, data_source_id, external_id, category, name, start_at, end_at, utc_offset_seconds, time_zone, local_date, entry_method) values ($1, $2, $3, $4, $5, $6, $6, 0, 'UTC', $7, 'assistant') returning id",
        [userId, sourceId, randomUUID(), category, name, at, date],
      );
      return row.rows[0].id as string;
    };
    const meal = async (date: string, time: string, type: string, name: string | null, items: SeedItem[], itemised = true) => {
      const id = await event("meal", date, time, name);
      await db.query("insert into meal_details (event_id, meal_type, itemised) values ($1, $2, $3)", [id, type, itemised]);
      for (const [position, item] of items.entries()) {
        await db.query(
          "insert into meal_items (user_id, event_id, position, name, quantity, unit, food_source, energy_kcal, protein_g, carbs_g, fat_g, fibre_g, sodium_mg, alcohol_g, nutrient_sources) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)",
          [
            userId, id, position, item.name, item.quantity ?? null, item.unit ?? null, item.source ?? null, item.kcal, item.protein ?? null, item.carbs ?? null, item.fat ?? null, item.fibre ?? null, item.sodium ?? null,
            item.alcohol ?? null, item.from ? JSON.stringify(Object.fromEntries(columns(item).map((key) => [key, item.from]))) : null,
          ],
        );
      }
    };
    const water = async (date: string, time: string, ml: number) => {
      const id = await event("hydration", date, time, null);
      await db.query("insert into hydration_details (event_id, volume_ml) values ($1, $2)", [id, ml]);
    };
    const daysAgo = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

    await db.query(
      "insert into nutrition_goals (user_id, effective_from, energy_kcal, protein_g, water_ml, sugar_g, sodium_mg, caffeine_mg, alcohol_g, target_weight_kg) values ($1, $2, 2400, 130, 2500, 50, 2300, 400, 10, 70)",
      [userId, daysAgo(60)],
    );
    await meal(today, "00:05", "breakfast", null, [
      { name: "Oat porridge", quantity: 60, unit: "g", kcal: 228, protein: 8, carbs: 38, fat: 4, fibre: 6, sodium: 4, from: "label" },
      { name: "Hazelnut spread", quantity: 15, unit: "g", source: "open_food_facts", kcal: 81, protein: 1, carbs: 9, fat: 5, from: "open_food_facts" },
      // Stored before sources were kept: nothing is claimed about where its figure came from.
      { name: "Coffee with milk", quantity: 250, unit: "ml", kcal: 40 },
    ]);
    await meal(today, "00:10", "lunch", "Lunch at the café", [{ name: "Lunch at the café", kcal: 650, protein: 32, carbs: 70, fat: 24, alcohol: 14, from: "estimate" }], false);
    await water(today, "00:06", 500);
    await water(today, "00:12", 250);
    // Four weeks of history, with two days on which nothing was logged.
    for (let back = 1; back <= 27; back++) {
      if (back === 9 || back === 16) continue;
      await meal(daysAgo(back), "12:00", "other", null, [{ name: "Day total", kcal: 2100 + ((back * 137) % 600), protein: 95 + ((back * 13) % 50), carbs: 240 + ((back * 29) % 90), fat: 70 + ((back * 7) % 30) }], false);
      if (back % 3 !== 0) await water(daysAgo(back), "15:00", 1500 + ((back * 211) % 1200));
    }
  } finally {
    await db.end();
  }
}

test("nutrition: empty state, then a day with meals, targets and trends", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `nutrition-${project}@example.com`);

  await page.getByRole("link", { name: "Nutrition" }).click();
  await expect(page.getByRole("heading", { name: "No nutrition data yet" })).toBeVisible();
  await expect(page.getByText(/once your AI assistant logs them/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Connect your AI assistant" })).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-nutrition-empty.png`, fullPage: true });

  const account = (await (await page.request.get("/api/account")).json()) as { id: string };
  const { today } = (await (await page.request.get("/api/data/nutrition/day")).json()) as { today: string };
  await seedNutrition(account.id, today);
  await page.reload();

  await expect(page.getByRole("heading", { level: 1, name: "Nutrition" })).toBeVisible();
  await expect(page.getByText(/All figures are estimates/)).toBeVisible();
  await expect(page.getByText(/^Today, /)).toBeVisible();

  const totals = page.getByRole("region", { name: "Day totals" });
  await expect(totals).toContainText("999 kcal");
  await expect(totals).toContainText("target 2,400 kcal");
  await expect(totals).toContainText("750 ml");
  await expect(totals).toContainText("target 2,500 ml");
  // Coffee has no protein figure, so the day's protein is marked as undercounted rather than shown as exact.
  await expect(totals).toContainText("41 g");
  await expect(totals).toContainText("some items have no figure");

  const breakfast = page.getByRole("region", { name: "Breakfast" });
  await expect(breakfast.getByRole("row", { name: /Oat porridge/ })).toContainText("228 kcal");
  await expect(breakfast.getByRole("row", { name: /Oat porridge/ })).toContainText("figures from nutrition label");
  await expect(breakfast.getByRole("row", { name: /Hazelnut spread/ })).toContainText("figures from Open Food Facts");
  await expect(breakfast.getByRole("row", { name: /Coffee with milk/ })).toContainText("–");
  await expect(breakfast.getByRole("row", { name: /Total/ })).toContainText("349 kcal");
  const lunch = page.getByRole("region", { name: "Lunch at the café" });
  await expect(lunch).toContainText("Logged as a whole meal");
  await expect(lunch.getByRole("row")).toHaveCount(2);
  await expect(lunch).toContainText("Where the figures come from: estimate.");

  // The day against the goals: targets to reach and limits to stay under read differently.
  const goals = page.getByRole("region", { name: "Goals for this day" });
  await expect(goals.getByRole("row", { name: /Energy/ })).toContainText("1,401 kcal left");
  await expect(goals.getByRole("row", { name: /Protein/ })).toContainText("89 g to go");
  await expect(goals.getByRole("row", { name: /Water/ })).toContainText("1,750 ml to go");
  await expect(goals.getByRole("row", { name: /Sugar/ })).toContainText("not recorded");
  await expect(goals.getByRole("row", { name: /Sodium/ })).toContainText("cannot tell: some items have no figure");
  await expect(goals.getByRole("row", { name: /Caffeine/ })).toContainText("within the limit");
  await expect(goals).toContainText("Weight: none recorded, target 70 kg.");
  // Alcohol is tracked only when the user switches it on.
  await expect(page.getByRole("row", { name: /Alcohol/ })).toHaveCount(0);
  await expect(page.getByText(/750 ml in 2 entries/)).toBeVisible();
  await expect(page.getByRole("row", { name: /Fibre/ })).toContainText("at least");

  for (const title of ["Energy", "Protein, carbohydrate and fat", "Water"]) {
    await expect(page.getByRole("img", { name: new RegExp(`^${title}`) })).toBeVisible();
  }
  await expect(page.locator(".chart-legend").first()).toContainText("EnergyTarget");
  await expect(page.getByText(/over 26 days with meals/)).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-nutrition.png`, fullPage: true });

  // Read-only: there is nothing to type nutrition data into.
  expect(await page.locator("main input, main textarea, main select").count()).toBe(0);

  await expect(page.getByRole("button", { name: "Next day" })).toBeDisabled();
  await page.getByRole("button", { name: "Previous day" }).click();
  await expect(page.getByText(/^Today, /)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Meal" })).toContainText("Logged as a whole meal");
  for (let step = 0; step < 8; step++) await page.getByRole("button", { name: "Previous day" }).click();
  await expect(page.getByText("Nothing logged on this day.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Day totals" })).toContainText("target 2,400 kcal");
  await page.screenshot({ path: `${SHOTS}/${project}-nutrition-nothing.png`, fullPage: true });
  await page.getByRole("button", { name: /Go to the latest entry/ }).click();
  await expect(page.getByText(/^Today, /)).toBeVisible();

  // Alcohol: switched on in the profile, shown on the page; switched off again, hidden but not deleted.
  await page.getByRole("link", { name: "Profile" }).click();
  const tracking = page.getByRole("checkbox", { name: "Show alcohol in my nutrition data" });
  await expect(tracking).not.toBeChecked();
  await tracking.check();
  await page.getByLabel("Count drinks as").selectOption("uk");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-profile-alcohol.png`, fullPage: true });
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByRole("status")).toHaveText("Profile saved.");
  await page.getByRole("link", { name: "Nutrition" }).click();
  await expect(page.getByRole("region", { name: "Goals for this day" }).getByRole("row", { name: /Alcohol/ })).toContainText("14 g (1.8 UK units)");
  await expect(page.getByRole("region", { name: "Goals for this day" }).getByRole("row", { name: /Alcohol/ })).toContainText("4 g over");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-nutrition-alcohol.png`, fullPage: true });
  await page.getByRole("link", { name: "Profile" }).click();
  await expect(page.getByRole("checkbox", { name: "Show alcohol in my nutrition data" })).toBeChecked();
  await expect(page.getByLabel("Count drinks as")).toHaveValue("uk");
  await page.getByRole("checkbox", { name: "Show alcohol in my nutrition data" }).uncheck();
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByRole("status")).toHaveText("Profile saved.");
  await page.getByRole("link", { name: "Nutrition" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Nutrition" })).toBeVisible();
  await expect(page.getByRole("row", { name: /Alcohol/ })).toHaveCount(0);
});
