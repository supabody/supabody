import { type Page, expect, test } from "@playwright/test";
import { allowStorage, noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const mondayAfter = (date: string) => addDays(date, 7 - ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

async function today(page: Page): Promise<string> {
  return ((await (await page.request.get("/api/plan/calendar")).json()) as { today: string }).today;
}

test("set a max, start a program with weights from it, and stop it", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `programs-${project}@example.com`);
  await allowStorage(page, ["activity"]);

  // A max for the squat, picked from the library.
  await page.goto("/train/maxes");
  await expect(page.getByRole("heading", { name: "Maxes", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Add a max" }).click();
  await page.getByPlaceholder("e.g. dumbbell row").fill("barbell squat");
  await page.getByRole("list", { name: "Exercises found" }).getByRole("button", { name: /^Barbell Squat/ }).first().click();
  await page.getByLabel("One-rep max (kg)").fill("100");
  await expect(page.getByText("Training max: 90 kg")).toBeVisible();
  await page.getByRole("button", { name: "Save max" }).click();
  const maxes = page.getByRole("list", { name: "Your maxes" });
  await expect(maxes.getByText("Barbell Squat")).toBeVisible();
  await expect(maxes.getByText("1RM 100 kg · training max 90 kg (90%)")).toBeVisible();
  await noSidewaysScroll(page);

  // Today offers the programs.
  await page.goto("/");
  await expect(page.getByLabel("Strength programs").getByRole("link", { name: "Beginner barbell, three days" })).toBeVisible();

  // The programs, one in full, and Start.
  await page.goto("/train");
  await page.getByRole("link", { name: "See programs" }).click();
  await expect(page.getByRole("heading", { name: "Programs", level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "Beginner barbell, three days" }).click();
  await expect(page.getByRole("heading", { name: "Beginner barbell, three days", level: 1 })).toBeVisible();
  await expect(page.getByRole("region", { name: "Day 1: Full body A" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Main lifts" }).getByText("no max yet")).toHaveCount(4);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/program-${project}.png`, fullPage: true });
  await expect(page.getByRole("group", { name: "Training days (3 of 3)" }).getByRole("button", { name: "Wed", pressed: true })).toBeVisible();
  await page.getByRole("button", { name: "Start program" }).click();

  // Back on Programs: the program runs, and its next workout carries weights from the max.
  await expect(page.getByRole("heading", { name: "Programs", level: 1 })).toBeVisible();
  const current = page.getByRole("region", { name: "Your program" });
  await expect(current.getByText(/^Week 1 of 12/)).toBeVisible();
  await current.getByRole("link", { name: /^Next: Full body/ }).click();
  await expect(page.getByRole("heading", { name: /^Full body [AB]$/, level: 1 })).toBeVisible();
  await expect(page.getByText(/3 × 5 · 67\.5 kg · 75% TM/).first()).toBeVisible();
  await noSidewaysScroll(page);

  // Today shows where the user is in it.
  await page.goto("/");
  await expect(page.getByLabel("Your program")).toContainText("Beginner barbell, three days, week 1 of 12");

  // Stop it.
  await page.goto("/train/programs");
  await page.getByRole("region", { name: "Your program" }).getByRole("button", { name: "Stop program" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Stop program" }).click();
  await expect(page.getByRole("region", { name: "Your program" })).toHaveCount(0);
});

test("drag a strength day to another day, and see the muscles worked", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `drag-${project}@example.com`);
  await allowStorage(page, ["activity"]);
  const now = await today(page);
  // Next week's Tuesday to Thursday: always ahead, and both in one week view.
  const from = addDays(mondayAfter(now), 1);
  const to = addDays(from, 2);
  const created = await page.request.post("/api/strength/plan/workouts", { data: { date: from, name: "Leg day", strength: [{ exerciseId: "Barbell_Squat", name: "Back squat", sets: [{ reps: 5, weightKg: 80 }] }] } });
  expect(created.status()).toBe(201);

  await page.goto("/plan");
  await page.getByRole("group", { name: "View" }).getByRole("button", { name: "Week" }).click();
  await page.getByRole("button", { name: "Next week" }).click();
  const source = page.locator(`[data-drop-date="${from}"]`).getByRole("link", { name: /Leg day/ });
  await expect(source).toBeVisible();
  const target = page.locator(`[data-drop-date="${to}"]`);
  // On a phone the days are rows: start with the workout at the top, so Thursday is on screen too.
  await source.evaluate((element) => element.scrollIntoView({ block: "start" }));
  const a = (await source.boundingBox())!;
  const b = (await target.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 10, a.y + a.height / 2 + 10, { steps: 3 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await expect(target).toHaveClass(/drop-over/);
  await page.mouse.up();
  await expect(page.locator(`[data-drop-date="${to}"]`).getByRole("link", { name: /Leg day/ })).toBeVisible();
  await expect(page.locator(`[data-drop-date="${from}"]`).getByRole("link", { name: /Leg day/ })).toHaveCount(0);
  await noSidewaysScroll(page);

  // A workout done in the app today: squats show on the muscle map.
  const session = (await (await page.request.post("/api/strength/sessions", { data: { name: "Quick squat" } })).json()) as { session: { id: string; version: number } };
  const state = {
    exercises: [
      {
        key: "e1", exerciseId: "Barbell_Squat", name: "Barbell Squat", note: null, userNote: null, supersetGroup: null, restSeconds: 90, perSide: false, trackingType: "weight_reps", muscleGroup: "legs", equipment: "barbell",
        sets: [1, 2, 3].map((n) => ({ key: `s${n}`, setType: "normal", planned: null, weightKg: 80, reps: 5, durationS: null, distanceM: null, done: true })),
      },
    ],
  };
  expect((await page.request.put(`/api/strength/sessions/${session.session.id}`, { data: { version: session.session.version, state } })).ok()).toBe(true);
  expect((await page.request.post(`/api/strength/sessions/${session.session.id}/finish`, { data: { rating: "good" } })).ok()).toBe(true);

  await page.goto("/progress#muscles");
  const muscles = page.getByRole("region", { name: "Muscles" });
  await expect(muscles.getByRole("heading", { name: "Muscles worked" })).toBeVisible();
  await expect(muscles.locator('g[data-muscle="quadriceps"]').first()).toHaveAttribute("data-sets", "3");
  await expect(muscles.getByRole("list", { name: "Sets per muscle" }).getByText("Quadriceps")).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/muscles-${project}.png`, fullPage: true });

  // The exercise's progress chart, from the Strength table.
  await page.getByRole("region", { name: "Strength" }).getByRole("button", { name: "Barbell Squat" }).click();
  await expect(page.getByRole("dialog").getByText("Your progress")).toBeVisible();
});

test("a set ticked just before the page is closed still reaches the server", async ({ page, context }, testInfo) => {
  await signIn(page, `closing-${testInfo.project.name}@example.com`);
  await allowStorage(page, ["activity"]);
  const created = await page.request.post("/api/strength/plan/workouts", { data: { date: await today(page), name: "Short one", strength: [{ name: "Push Up", sets: [{ reps: 10 }, { reps: 10 }] }] } });
  const plannedWorkoutId = ((await created.json()) as { id: string }).id;
  const session = ((await (await page.request.post("/api/strength/sessions", { data: { plannedWorkoutId } })).json()) as { session: { id: string } }).session;
  await page.goto(`/train/${session.id}`);
  await page.getByRole("button", { name: "Log Push Up, set 1" }).click();
  // Closed at once, well inside the short wait before a save.
  await page.close({ runBeforeUnload: true });
  const other = await context.newPage();
  await expect(async () => {
    const saved = (await (await other.request.get(`/api/strength/sessions/${session.id}`)).json()) as { session: { state: { exercises: Array<{ sets: Array<{ done: boolean }> }> } } };
    expect(saved.session.state.exercises[0]!.sets.map((set) => set.done)).toEqual([true, false]);
  }).toPass({ timeout: 5000 });
});
