import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import pg from "pg";
import { noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://dynadash:dynadash@localhost:5437/postgres";
const DB_NAME = process.env.E2E_DATABASE_NAME ?? "dynadash_e2e";

/** Six weeks of meals as the assistant's tools would have stored them, with one day left empty and goals that change once. */
async function seed(userId: string, today: string) {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB_NAME}`;
  const db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  try {
    const source = await db.query("insert into data_sources (user_id, provider, key) values ($1, 'assistant', 'default') returning id", [userId]);
    const daysAgo = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
    const meal = async (date: string, time: string, type: string, name: string, kcal: number, protein: number, sodium: number | null) => {
      const at = `${date}T${time}:00Z`;
      const event = await db.query(
        "insert into events (user_id, data_source_id, external_id, category, name, start_at, end_at, utc_offset_seconds, time_zone, local_date, entry_method) values ($1, $2, $3, 'meal', $4, $5, $5, 0, 'UTC', $6, 'assistant') returning id",
        [userId, source.rows[0].id, randomUUID(), name, at, date],
      );
      await db.query("insert into meal_details (event_id, meal_type, itemised) values ($1, $2, false)", [event.rows[0].id, type]);
      await db.query("insert into meal_items (user_id, event_id, position, name, energy_kcal, protein_g, carbs_g, fat_g, sodium_mg) values ($1, $2, 0, $3, $4, $5, $6, $7, $8)", [
        userId, event.rows[0].id, name, kcal, protein, Math.round(kcal / 10), Math.round(kcal / 30), sodium,
      ]);
    };
    await db.query("insert into nutrition_goals (user_id, effective_from, energy_kcal, protein_g, sodium_mg) values ($1, $2, 2300, 110, 2300)", [userId, daysAgo(60)]);
    await db.query("insert into nutrition_goals (user_id, effective_from, energy_kcal, protein_g, sodium_mg) values ($1, $2, 2300, 120, 2300)", [userId, daysAgo(10)]);
    for (let back = 1; back <= 42; back++) {
      if (back === 5) continue;
      const date = daysAgo(back);
      if (back % 2 === 0) await meal(date, "07:30", "breakfast", "Porridge", 400, 15, 100);
      await meal(date, "12:30", "lunch", "Lunch", back % 4 === 0 ? 1100 : 700, 45, 900);
      await meal(date, back % 3 === 0 ? "20:45" : "18:15", "dinner", "Dinner", 900 + ((back * 53) % 300), 50, back % 7 === 0 ? 1800 : 900);
    }
    await meal(today, "00:05", "breakfast", "Porridge", 400, 15, 100);
  } finally {
    await db.end();
  }
}

test("nutrition trends: averages, calendar periods and meal patterns", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `nutrition-trends-${project}@example.com`);
  const account = (await (await page.request.get("/api/account")).json()) as { id: string };
  const { today } = (await (await page.request.get("/api/data/nutrition/day")).json()) as { today: string };
  await seed(account.id, today);
  await page.getByRole("link", { name: "Nutrition" }).click();

  const trends = page.getByRole("region", { name: "Trends", exact: true });
  await expect(trends.getByRole("heading", { level: 2, name: "Trends" })).toBeVisible();
  await expect(trends).toContainText("They describe your log; they are not advice.");

  // 7, 14 and 30 days: today is running and stays out; the empty day is left out, not counted as zero.
  const windows = page.getByRole("region", { name: "Averages over the last days" });
  await expect(windows).toContainText("6 days with meals out of 7.");
  await expect(windows).toContainText("Today is still running and is not averaged yet.");
  await expect(windows.getByRole("row", { name: /Energy/ })).toContainText("budget 2,300 kcal");
  await expect(windows.getByRole("row", { name: /Energy/ })).toContainText("6 days counted");
  await expect(windows.getByRole("row", { name: /Protein/ })).toContainText("target 120 g");
  await expect(windows.getByRole("row", { name: /Sodium/ })).toContainText("limit 2,300 mg");
  await windows.getByRole("button", { name: "30 days" }).click();
  await expect(windows.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(windows).toContainText("29 days with meals out of 30.");
  await expect(windows.getByRole("row", { name: /Protein/ })).toContainText("the goal changed in these 30 days");
  await expect(windows).toContainText(/Meals logged \d+ days in a row/);

  // Calendar periods: weeks first, then months on request.
  const periods = page.getByRole("region", { name: "Averages by period" });
  await expect(periods.getByRole("img", { name: /^Average energy by week/ })).toBeVisible();
  await expect(periods.getByRole("row", { name: /Week of/ }).first()).toContainText("with meals out of");
  await periods.getByRole("button", { name: "Months" }).click();
  await expect(periods.getByRole("img", { name: /^Average energy by month/ })).toBeVisible();
  await expect(periods.getByRole("row", { name: /\(so far\)|days with meals/ }).first()).toContainText("kcal");
  await expect(periods).toContainText("Averages are per day with meals, not per calendar day.");

  // Patterns: every comparison shows the days behind it.
  const patterns = page.getByRole("region", { name: "Eating patterns" });
  await expect(patterns).toContainText("29 days with meals out of 30.");
  await expect(patterns.getByRole("row", { name: /With breakfast/ })).toContainText("kcal");
  await expect(patterns.getByRole("row", { name: /Late dinner/ })).toContainText("A dinner counts as late when logged from 20:00.");
  await expect(patterns.getByRole("row", { name: /Large lunch/ })).toContainText("1.25 times your median lunch");
  await expect(patterns.getByRole("row", { name: /^Weekend/ })).toBeVisible();
  await expect(patterns.getByRole("img", { name: /^Weekday energy/ })).toBeVisible();
  await expect(patterns).toContainText("A difference does not show that one thing causes the other.");

  // Read-only, and nothing about alcohol while tracking is off.
  expect(await page.locator("main input, main textarea, main select").count()).toBe(0);
  await expect(trends.getByText(/alcohol/i)).toHaveCount(0);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-nutrition-trends.png`, fullPage: true });
});

test("nutrition trends: too little data says so instead of showing a pattern", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `nutrition-thin-${project}@example.com`);
  const account = (await (await page.request.get("/api/account")).json()) as { id: string };
  const { today } = (await (await page.request.get("/api/data/nutrition/day")).json()) as { today: string };
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB_NAME}`;
  const db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  try {
    const source = await db.query("insert into data_sources (user_id, provider, key) values ($1, 'assistant', 'default') returning id", [account.id]);
    const date = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const event = await db.query(
      "insert into events (user_id, data_source_id, external_id, category, name, start_at, end_at, utc_offset_seconds, time_zone, local_date, entry_method) values ($1, $2, $3, 'meal', 'Lunch', $4, $4, 0, 'UTC', $5, 'assistant') returning id",
      [account.id, source.rows[0].id, randomUUID(), `${date}T12:00:00Z`, date],
    );
    await db.query("insert into meal_details (event_id, meal_type, itemised) values ($1, 'lunch', false)", [event.rows[0].id]);
    await db.query("insert into meal_items (user_id, event_id, position, name, energy_kcal) values ($1, $2, 0, 'Lunch', 800)", [account.id, event.rows[0].id]);
  } finally {
    await db.end();
  }
  await page.getByRole("link", { name: "Nutrition" }).click();
  await expect(page.getByRole("region", { name: "Eating patterns" })).toContainText("Not enough data yet: patterns need at least 7 days with meals.");
  const windows = page.getByRole("region", { name: "Averages over the last days" });
  await expect(windows.getByRole("row", { name: /Energy/ })).toContainText("1 day counted");
  await expect(windows.getByRole("row", { name: /Protein/ })).toHaveCount(0);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-nutrition-trends-thin.png`, fullPage: true });
});
