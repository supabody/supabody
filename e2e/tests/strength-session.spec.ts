import { readFileSync } from "node:fs";
import path from "node:path";
import { type Page, expect, test } from "@playwright/test";
import pg from "pg";
import { allowStorage, noSidewaysScroll, signIn } from "./helpers.js";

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

const WORKOUT = [
  { name: "Goblet Squat", restSeconds: 60, note: "Sit between the heels", sets: [{ reps: 10, weightKg: 16 }, { reps: 10, weightKg: 16 }] },
  { exerciseId: "Barbell_Bench_Press_-_Medium_Grip", name: "Barbell Bench Press", supersetGroup: "A", sets: [{ reps: 8, weightKg: 40 }, { reps: 8, weightKg: 40 }] },
  { name: "Bent Over Barbell Row", supersetGroup: "A", sets: [{ reps: 10, weightKg: 30 }, { reps: 10, weightKg: 30 }] },
];

/**
 * A strength workout for today as an assistant would have planned it: made through the app's own
 * route, then marked as the assistant's. One ride is uploaded too, so Today shows its full page.
 */
async function seed(page: Page) {
  await allowStorage(page, ["activity"]);
  const uploaded = await page.request.put("/api/imports?filename=ride.fit", { data: readFileSync(path.resolve("fixtures/ride.fit")), headers: { "content-type": "application/octet-stream" } });
  expect(uploaded.ok()).toBe(true);
  await expect(async () => {
    const list = await (await page.request.get("/api/data/activities?limit=5&offset=0")).json();
    expect(list.total).toBe(1);
  }).toPass({ timeout: 15_000 });
  const { today } = (await (await page.request.get("/api/plan/calendar")).json()) as { today: string };
  const plan = async (date: string, name: string) => {
    const created = await page.request.post("/api/strength/plan/workouts", { data: { date, name, description: "Keep two reps in reserve on every set.", strength: WORKOUT } });
    expect(created.status()).toBe(201);
    return ((await created.json()) as { id: string }).id;
  };
  const todays = await plan(today, "Full Body A");
  const later = await plan(addDays(today, 1), "Full Body B");
  const db = database();
  await db.connect();
  try {
    await db.query("update planned_workouts set source = 'assistant', user_modified = false where id = any($1)", [[todays, later]]);
  } finally {
    await db.end();
  }
  return { today, todays, later };
}

test("a planned strength workout, from Today through the gym screen to the activity", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `strength-${project}@example.com`);
  const { todays } = await seed(page);

  // Today: the workout, what it holds and where it came from.
  await page.goto("/");
  const card = page.getByRole("region", { name: "Today's plan" });
  await expect(card.getByRole("link", { name: "Full Body A", exact: true })).toBeVisible();
  await expect(card.getByText("3 exercises · 6 sets · from your assistant")).toBeVisible();
  await expect(card.getByText("Goblet Squat")).toBeVisible();
  await expect(card.getByText("A1", { exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "This week's workouts" })).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/strength-today-${project}.png`, fullPage: true });

  // Preview, with superset labels and the exercise sheet with its credits.
  await card.getByRole("link", { name: "Preview" }).click();
  await expect(page.getByRole("heading", { name: "Full Body A", level: 1 })).toBeVisible();
  const exercises = page.getByRole("list", { name: "Exercises" });
  await expect(exercises.getByLabel("Superset A1")).toBeVisible();
  await expect(exercises.getByLabel("Superset A2")).toBeVisible();
  await page.getByRole("button", { name: "About Barbell Bench Press" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("img", { name: /Barbell Bench Press/ }).first()).toBeVisible();
  await expect(sheet.locator("figcaption [data-credit]").first()).toContainText("Everkinetic");
  await expect(sheet.locator("figcaption [data-credit]").first()).toContainText("via wger.de");
  await expect(sheet.locator("figcaption [data-credit]").first()).toContainText("resized to 400 px");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/strength-exercise-${project}.png` });
  await sheet.getByRole("button", { name: "Close" }).click();
  await noSidewaysScroll(page);

  // Start: the gym screen, prefilled from the plan.
  await page.getByRole("button", { name: "Start workout" }).click();
  await expect(page).toHaveURL(/\/train\/[0-9a-f-]+$/);
  await expect(page.getByLabel("Sets logged")).toHaveText("0/6 sets");
  await expect(page.getByLabel("Goblet Squat, set 1, weight in kg")).toHaveValue("16");
  await page.getByRole("button", { name: "Log Goblet Squat, set 1" }).click();
  // Rest starts after a set.
  const rest = page.getByRole("timer", { name: "Rest" });
  await expect(rest).toContainText("Rest");
  await page.screenshot({ path: `${SHOTS}/strength-session-${project}.png`, fullPage: true });
  await rest.getByRole("button", { name: "Skip" }).click();
  await expect(rest).toHaveCount(0);
  // A heavier second set.
  await page.getByLabel("Goblet Squat, set 2, weight in kg").fill("18");
  await page.getByRole("button", { name: "Log Goblet Squat, set 2" }).click();
  await rest.getByRole("button", { name: "Skip" }).click();

  // Superset: after the bench press comes the row straight away, then rest.
  await page.getByRole("article", { name: "Barbell Bench Press" }).getByRole("button", { name: /Barbell Bench Press/, expanded: false }).click();
  await page.getByRole("button", { name: "Log Barbell Bench Press, set 1" }).click();
  await expect(rest).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Log Bent Over Barbell Row, set 1" })).toBeVisible();
  await page.getByRole("button", { name: "Log Bent Over Barbell Row, set 1" }).click();
  await expect(rest).toBeVisible();
  await rest.getByRole("button", { name: "Skip" }).click();

  // Add an exercise from the library: a timed one.
  await page.getByRole("button", { name: "Add exercise" }).click();
  await page.getByRole("dialog").getByLabel("Search exercises").fill("plank");
  await page.getByRole("dialog").getByRole("list", { name: "Exercises found" }).getByRole("button").first().click();
  const added = page.getByRole("article").last();
  await added.getByRole("textbox", { name: /set 1, seconds/ }).fill("45");
  await added.getByRole("button", { name: /^Log .*set 1$/ }).click();
  await expect(page.getByLabel("Sets logged")).toHaveText("5/9 sets");
  await noSidewaysScroll(page);

  // Nothing is lost on a reload.
  await expect(async () => {
    await page.reload();
    await expect(page.getByLabel("Sets logged")).toHaveText("5/9 sets", { timeout: 1000 });
  }).toPass({ timeout: 10_000 });

  // Finish with a rating and a note.
  await page.getByRole("button", { name: "Finish" }).click();
  const finish = page.getByRole("dialog", { name: "Finish workout" });
  await expect(finish).toContainText("5 of 9 sets");
  await finish.getByRole("button", { name: "Good" }).click();
  await finish.getByLabel("Notes").fill("Squats felt easy; go to 20 kg.");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/strength-finish-${project}.png` });
  await finish.getByRole("button", { name: "Save & finish" }).click();

  // The activity, with the sets as logged.
  await expect(page).toHaveURL(/\/activities\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name: "Goblet Squat" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Bent Over Barbell Row" })).toBeVisible();
  await expect(page.getByText("18 kg")).toBeVisible();

  // The plan shows it done.
  await page.goto(`/plan/workouts/${todays}`);
  await expect(page.getByText(/Done as/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Start workout" })).toHaveCount(0);
});

test("planned strength days can be moved, skipped, changed and built in the app", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `strength-plan-${project}@example.com`);
  const { today, later } = await seed(page);

  await page.goto(`/plan/workouts/${later}`);
  await expect(page.getByRole("heading", { name: "Full Body B", level: 1 })).toBeVisible();
  // Move it a day later.
  await page.getByRole("button", { name: "Move" }).click();
  await page.getByRole("dialog").getByLabel("New date").fill(addDays(today, 2));
  await page.getByRole("dialog").getByRole("button", { name: "Move" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(async () => {
    const workout = await (await page.request.get(`/api/plan/workouts/${later}`)).json();
    expect(workout.date).toBe(addDays(today, 2));
  }).toPass({ timeout: 5000 });
  // Skip it, then change one's mind.
  await page.getByRole("button", { name: "Skip" }).click();
  await expect(page.getByRole("button", { name: "Don’t skip" })).toBeVisible();
  await page.getByRole("button", { name: "Don’t skip" }).click();
  await expect(page.getByRole("button", { name: "Skip" })).toBeVisible();

  // Change it: it becomes the user's own, which the assistant then leaves alone.
  await page.getByRole("link", { name: "Edit" }).click();
  await expect(page.getByRole("heading", { name: "Edit workout" })).toBeVisible();
  await page.getByLabel("Name").fill("Full Body B (lighter)");
  await page.getByRole("button", { name: "Remove Bent Over Barbell Row", exact: true }).click();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/strength-edit-${project}.png`, fullPage: true });
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("heading", { name: "Full Body B (lighter)", level: 1 })).toBeVisible();
  await expect(page.getByText("You changed this workout here")).toBeVisible();
  const workout = await (await page.request.get(`/api/plan/workouts/${later}`)).json();
  expect(workout).toMatchObject({ userModified: true, exerciseCount: 2 });
  // The superset of one is no superset any more.
  expect(workout.strength[1].supersetGroup ?? null).toBeNull();

  // Save it for later, and plan it again on an empty day.
  await page.getByRole("button", { name: "Save for later" }).click();
  await expect(page.getByRole("button", { name: "Saved for later" })).toBeVisible();
  await page.goto(`/plan/new?date=${addDays(today, 4)}`);
  const saved = page.getByRole("region", { name: "Saved workouts" });
  await expect(saved.getByText("Full Body B (lighter)")).toBeVisible();
  await saved.getByRole("button", { name: /^Plan on/ }).click();
  await expect(page.getByRole("heading", { name: "Full Body B (lighter)", level: 1 })).toBeVisible();
  await noSidewaysScroll(page);

  // Credits for the exercise library.
  await page.goto("/credits");
  await expect(page.getByRole("heading", { name: "Credits" })).toBeVisible();
  await expect(page.getByRole("link", { name: "wger.de" })).toBeVisible();
  await noSidewaysScroll(page);
});
