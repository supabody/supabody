import { readFileSync } from "node:fs";
import path from "node:path";
import { type Page, expect, test } from "@playwright/test";
import pg from "pg";
import { allowStorage, noSidewaysScroll, signIn, openMenu } from "./helpers.js";

const SHOTS = "test-results/screens";
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://supabody:supabody@localhost:5437/postgres";

function database() {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${process.env.E2E_DATABASE_NAME ?? "supabody_e2e"}`;
  return new pg.Client({ connectionString: url.toString() });
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * A plan as an assistant would have written it, put straight into the database
 * (the web app cannot write plan data): a goal, a plan, and workouts around
 * today, one of them done and matched to an uploaded ride.
 */
async function seedPlan(page: Page) {
  const uploaded = await page.request.put("/api/imports?filename=ride.fit", { data: readFileSync(path.resolve("fixtures/ride.fit")), headers: { "content-type": "application/octet-stream" } });
  expect(uploaded.ok()).toBe(true);
  let activityId = "";
  await expect(async () => {
    const list = await (await page.request.get("/api/data/activities?limit=5&offset=0")).json();
    expect(list.total).toBe(1);
    activityId = list.activities[0].id;
  }).toPass({ timeout: 15_000 });
  const { id: userId } = await (await page.request.get("/api/account")).json();
  const { today } = (await (await page.request.get("/api/plan/calendar")).json()) as { today: string };

  const db = database();
  await db.connect();
  try {
    const one = async (sql: string, values: unknown[]) => (await db.query(sql, values)).rows[0].id as string;
    // The fixture ride becomes today's ride, so the calendar shows it next to its plan.
    await db.query("update events set start_at = start_at + ($2::date - local_date) * interval '1 day', end_at = end_at + ($2::date - local_date) * interval '1 day', local_date = $2::date where id = $1", [activityId, today]);
    const goal = await one("insert into goals (user_id, kind, name, event_date, sport, distance_m, priority, target_time_s, course_surface, course_profile, elevation_gain_m) values ($1, 'event', 'Lakeside Gran Fondo', $2, 'cycling', 120000, 'A', 16200, 'road', 'rolling', 1400) returning id", [userId, addDays(today, 10)]);
    const plan = await one("insert into training_plans (user_id, name, goal_id, start_date, end_date, notes) values ($1, 'Fondo build', $2, $3, $4, 'Two key rides a week, one long ride at the weekend.') returning id", [userId, goal, addDays(today, -7), addDays(today, 10)]);

    const template = await one("insert into workout_templates (user_id, name, sport, environment, in_library) values ($1, 'VO2 intervals', 'cycling', 'indoor', false) returning id", [userId]);
    const step = "insert into workout_template_steps (block_id, index, name, intensity, end_type, end_value, targets) values ($1, $2, $3, $4, 'time', $5, $6::jsonb)";
    const block = (index: number, name: string, repeat: number) => one("insert into workout_template_blocks (template_id, index, name, repeat_count) values ($1, $2, $3, $4) returning id", [template, index, name, repeat]);
    const power = (low: number, high?: number) => JSON.stringify([{ metric: "power", unit: "percent_threshold", low, ...(high ? { high } : {}) }]);
    await db.query(step, [await block(0, "Warm up", 1), 0, null, "warmup", 600, power(50, 65)]);
    const main = await block(1, "Main set", 4);
    await db.query(step, [main, 0, "Hard", "active", 240, power(110, 120)]);
    await db.query(step, [main, 1, "Easy", "recovery", 240, power(50)]);
    await db.query(step, [await block(2, "Cool down", 1), 0, null, "cooldown", 600, power(45, 55)]);

    const planned = (name: string, sport: string, offset: number, status: string, extra: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = { user_id: userId, plan_id: plan, name, sport, scheduled_date: addDays(today, offset), status, ...extra };
      const keys = Object.keys(row);
      return one(`insert into planned_workouts (${keys.join(", ")}) values (${keys.map((_, index) => `$${index + 1}`).join(", ")}) returning id`, Object.values(row));
    };
    await planned("Tempo run", "running", -2, "missed", { planned_duration_s: 2700, planned_load: 45 });
    await planned("Endurance ride", "cycling", 0, "completed", { planned_duration_s: 3600, planned_load: 50, completed_event_id: activityId, match_method: "auto", description: "Steady, conversational pace." });
    const intervals = await planned("VO2 intervals", "cycling", 1, "planned", { template_id: template, time_of_day: "18:00", description: "Four hard efforts. Stop if the power drops." });
    await planned("Recovery swim", "swimming", 3, "skipped", { planned_duration_s: 1800, status_note: "Pool closed" });
    await planned("Long ride", "cycling", 5, "planned", { planned_duration_s: 10800, planned_distance_m: 80000, planned_load: 150 });
    await db.query(
      "insert into planned_workout_pushes (planned_workout_id, provider, user_id, external_id, state, pushed_at, warnings) values ($1, 'intervals_icu', $2, '9001', 'pushed', now(), $3::jsonb)",
      [intervals, userId, JSON.stringify(["Step 2 (Hard): an example warning about a target that was sent as text."])],
    );
    return { intervals, today };
  } finally {
    await db.end();
  }
}

test("calendar, plan and planned workout show the assistant's plan, read-only", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `plan-${project}@example.com`);
  await allowStorage(page, ["activity"]);

  // Before anything is planned, the pages say how a plan comes about.
  await openMenu(page, "Plan");
  await expect(page.getByRole("heading", { name: "No training plan yet" })).toBeVisible();
  await expect(page.getByText("Nothing planned or recorded in this month.")).toBeVisible();

  const { intervals } = await seedPlan(page);
  await page.reload();

  // Month view: the planned ride and the ride that fulfilled it are one entry, with how they compare.
  const calendar = page.getByTestId("calendar");
  const done = calendar.getByRole("link", { name: /Endurance ride/ });
  await expect(done).toHaveCount(1);
  await expect(done).toContainText("Done");
  await expect(done).toContainText("% of planned time");
  await expect(calendar.getByText("Not planned")).toHaveCount(0);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-calendar-month.png`, fullPage: true });

  await page.getByRole("button", { name: "Week", exact: true }).click();
  await expect(page.getByRole("button", { name: "Week", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(calendar.locator(".cal-day")).toHaveCount(7);
  await expect(calendar.getByRole("link", { name: /Endurance ride/ })).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-calendar-week.png`, fullPage: true });
  // Moving through time and back.
  await page.getByRole("button", { name: "Next week" }).click();
  await expect(calendar.getByRole("link", { name: /Endurance ride/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Today", exact: true }).click();
  await expect(calendar.getByRole("link", { name: /Endurance ride/ })).toBeVisible();
  expect(await page.locator("main input, main textarea, main select").count()).toBe(0);

  // Today: what is planned for the day, and what comes next.
  await openMenu(page, "Today");
  const todays = page.getByRole("region", { name: "Today's plan" });
  await expect(todays.getByRole("listitem")).toHaveCount(1);
  await expect(todays.getByRole("listitem")).toContainText("Endurance ride");
  await expect(todays.getByRole("listitem")).toContainText("Done");
  await expect(todays).toContainText("Next: VO2 intervals");
  await expect(page.getByRole("region", { name: "This week" })).toContainText(/planned/);

  // Plan: the goal and weeks with planned against done, above the calendar.
  await openMenu(page, "Plan");
  await expect(page.getByRole("heading", { level: 1, name: "Fondo build" })).toBeVisible();
  await expect(page.getByText(/for Lakeside Gran Fondo \(a goal, in 10 days\)/)).toBeVisible();
  await expect(page.getByText("1 of 3")).toBeVisible();
  await expect(page.getByRole("img", { name: /Load per week/ })).toBeVisible();
  await page.getByText("Where this plan takes you").click();
  await expect(page.getByRole("img", { name: /Training load if you follow the plan/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Goals" })).toBeVisible();
  await expect(page.getByText(/Rolling road, 1,?400 m climb/)).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-plan.png`, fullPage: true });
  expect(await page.locator("main input, main textarea, main select").count()).toBe(0);

  // Planned workout: steps drawn as an intensity profile, the step list, where it was sent, and a device file.
  await page.getByTestId("calendar").getByRole("link", { name: /VO2 intervals/ }).click();
  await expect(page).toHaveURL(new RegExp(`/plan/workouts/${intervals}$`));
  await expect(page.getByRole("heading", { level: 1, name: "VO2 intervals" })).toBeVisible();
  const profile = page.getByRole("img", { name: /Intensity profile of 10 steps over 52:00/ });
  await expect(profile).toBeVisible();
  await expect(profile.locator("rect")).toHaveCount(10);
  await expect(profile.locator("rect.hard")).toHaveCount(4);
  await expect(page.getByText("Main set · 4 times")).toBeVisible();
  await expect(page.getByText("Hard · 4:00 · Power 110–120% of threshold")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sent to other services" })).toBeVisible();
  await expect(page.getByText(/an example warning/)).toBeVisible();
  const fit = await page.request.get((await page.getByRole("link", { name: "Download as a FIT workout file" }).getAttribute("href"))!);
  expect(fit.ok()).toBe(true);
  expect(fit.headers()["content-type"]).toBe("application/vnd.ant.fit");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-planned-workout.png`, fullPage: true });
  expect(await page.locator("main input, main textarea, main select").count()).toBe(0);

  // The done one links to the activity it was matched with.
  await page.goto("/calendar");
  await expect(page).toHaveURL(/\/plan$/);
  await page.getByTestId("calendar").getByRole("link", { name: /Endurance ride/ }).click();
  await expect(page.getByText(/matched by sport and day/)).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/${project}-planned-workout-done.png`, fullPage: true });
  await page.getByRole("main").getByRole("link", { name: /Cycling/ }).click();
  await expect(page).toHaveURL(/\/activities\//);

  await page.goto("/plan/workouts/00000000-0000-4000-8000-000000000000");
  await expect(page.getByRole("heading", { name: "Workout not found" })).toBeVisible();
});
