import { expect, test } from "@playwright/test";
import pg from "pg";
import { noSidewaysScroll, openMenu, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://supabody:supabody@localhost:5437/postgres";
const DB_NAME = process.env.E2E_DATABASE_NAME ?? "supabody_e2e";

const item = (name: string, energyKcal: number, proteinG: number, quantity: number | null = null, unit: string | null = null) => ({
  name, quantity, unit, foodSource: null, foodId: null, barcode: null, otherNutrients: {}, nutrientSources: { energyKcal: "estimate", proteinG: "estimate" },
  nutrients: { energyKcal, proteinG, carbsG: null, fatG: null, fibreG: null, sugarG: null, addedSugarG: null, saturatedFatG: null, transFatG: null, sodiumMg: null, caffeineMg: null, alcoholG: null },
});

/** Puts planned meals and a goal straight into the database, as plan_meal and set_nutrition_goals would have. */
async function seedPlan(userId: string, today: string) {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB_NAME}`;
  const db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  const day = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  try {
    await db.query("insert into nutrition_goals (user_id, effective_from, energy_kcal, protein_g) values ($1, $2, 2200, 120)", [userId, day(-30)]);
    const plan = (date: string, time: string | null, type: string, name: string, items: unknown[], itemised = true) =>
      db.query("insert into planned_meals (user_id, planned_date, planned_time, meal_type, name, itemised, items) values ($1, $2, $3, $4, $5, $6, $7)", [userId, date, time, type, name, itemised, JSON.stringify(items)]);
    await plan(day(1), "08:00", "breakfast", "Porridge with berries", [item("Oat porridge", 300, 10, 60, "g"), item("Berries", 50, 1, 100, "g")]);
    await plan(day(1), null, "dinner", "Chili", [item("Chili", 900, 45)], false);
    await plan(day(-2), "12:30", "lunch", "Leftover soup", [item("Soup", 400, 20)], false);
  } finally {
    await db.end();
  }
}

test("food plan: empty, then planned meals by day with a projection, and plans never logged", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `food-plan-${project}@example.com`);
  await openMenu(page, "Nutrition");
  await page.getByRole("link", { name: "Food plan" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Food plan" })).toBeVisible();
  await expect(page.getByText("Nothing is planned for these days.")).toBeVisible();

  const account = (await (await page.request.get("/api/account")).json()) as { id: string };
  const { today } = (await (await page.request.get("/api/data/nutrition/planned")).json()) as { today: string };
  await seedPlan(account.id, today);
  await page.reload();

  await expect(page.getByText(/counts in no total until you tell your assistant/)).toBeVisible();
  const porridge = page.getByRole("row", { name: /Porridge with berries/ });
  await expect(porridge).toContainText("08:00, breakfast");
  await expect(porridge).toContainText("Oat porridge (60 g), Berries (100 g)");
  await expect(porridge).toContainText("350 kcal");
  await expect(page.getByRole("row", { name: /Chili/ })).toContainText("Sometime that day");
  await expect(page.getByText(/1,250 kcal, 56 g protein from what is logged and what is still planned/)).toBeVisible();
  await expect(page.getByText(/Energy: 1,250 kcal of 2,200 kcal, 950 kcal left/)).toBeVisible();

  const missed = page.getByRole("region", { name: "Not logged" });
  await expect(missed.getByRole("row", { name: /Leftover soup/ })).toContainText("Not logged");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-food-plan.png`, fullPage: true });

  // Read-only: nothing to type into.
  expect(await page.locator("main input, main textarea, main select").count()).toBe(0);
  await expect(page.getByRole("button", { name: "Previous week" })).toBeDisabled();
  await page.getByRole("button", { name: "Next week" }).click();
  await expect(page.getByText("Nothing is planned for these days.")).toBeVisible();
});
