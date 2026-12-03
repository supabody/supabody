import path from "node:path";
import { expect, test } from "@playwright/test";
import { allowStorage, noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";

test("training page: empty at first, then curves from an uploaded ride", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `training-real-${project}@example.com`);
  await allowStorage(page, ["activity"]);

  await page.getByRole("link", { name: "Training", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Training" })).toBeVisible();
  await expect(page.getByText("No best efforts in this period.")).toBeVisible();
  await page.getByLabel("Period").selectOption("all");
  await expect(page.getByRole("heading", { name: "No training data yet" })).toBeVisible();

  await page.getByRole("link", { name: "Data sources" }).click();
  await page.getByLabel("Choose files").setInputFiles(path.resolve("fixtures/ride.fit"));
  await expect(page.getByRole("row", { name: /ride\.fit/ })).toContainText("Imported");

  await page.getByRole("link", { name: "Training", exact: true }).click();
  await page.getByLabel("Period").selectOption("all");
  await expect(page.getByRole("heading", { name: "Cycling" })).toBeVisible();
  await expect(page.getByRole("img", { name: /^Power curve/ })).toBeVisible();
  await expect(page.locator(".recharts-line-curve").first()).toBeVisible();
  // The table names the activity each best came from.
  await page.getByText("Show as a table, with the activity each best came from").click();
  await expect(page.getByRole("row", { name: /^5 s/ })).toContainText(" W");
  await page.getByRole("row", { name: /^5 s/ }).getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1, name: "Cycling, road" })).toBeVisible();
});

test("training page: power and pace curves and time in zones", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `training-${project}@example.com`);
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const power = [[5, 890], [15, 760], [30, 610], [60, 480], [120, 410], [300, 352], [600, 318], [1200, 297], [1800, 281], [3600, 262], [5400, 241], [7200, 228]];
  const pace = [[400, 82], [1000, 221], [1609.344, 372], [5000, 1262], [10000, 2655], [21097.5, 5890]];
  await page.route("**/api/data/training/best-efforts**", (route) =>
    route.fulfill({
      json: {
        from: "2026-09-04",
        to: "2026-12-02",
        sports: [
          { sport: "cycling", activities: 31, power: power.map(([durationS, watts], index) => ({ durationS, watts, activityId: id(index % 3), date: `2026-11-${10 + index}` })), pace: [{ distanceM: 1000, timeS: 80, speedMps: 12.5, activityId: id(1), date: "2026-11-12" }] },
          { sport: "running", activities: 18, power: [], pace: pace.map(([distanceM, timeS], index) => ({ distanceM, timeS, speedMps: Number((distanceM! / timeS!).toFixed(3)), activityId: id(index % 3), date: `2026-10-${10 + index}` })) },
        ],
      },
    }),
  );
  await page.route("**/api/data/training/zones**", (route) => {
    const monthly = new URL(route.request().url()).searchParams.get("bucket") === "month";
    const periods = Array.from({ length: 13 }, (_, index) => {
      const start = monthly ? `${2025 + Math.floor((index + 11) / 12)}-${String(((index + 11) % 12) + 1).padStart(2, "0")}-01` : new Date(Date.UTC(2026, 8, 7 + index * 7)).toISOString().slice(0, 10);
      if (index === 0) return { start, activities: 0, hrZoneSeconds: null, powerZoneSeconds: null };
      const scale = (monthly ? 4 : 1) * (1 + 0.3 * Math.sin(index));
      const hr = [5400, 9000, 3600, 1800, 600].map((seconds) => Math.round(seconds * scale));
      return { start, activities: 5, hrZoneSeconds: index === 6 ? null : hr, powerZoneSeconds: index % 4 === 3 ? null : [1800, 5400, 2700, 1500, 900, 300, 60].map((seconds) => Math.round(seconds * scale)) };
    });
    return route.fulfill({ json: { from: "2026-09-04", to: "2026-12-02", bucket: monthly ? "month" : "week", sport: null, periods } });
  });

  await page.getByRole("link", { name: "Training", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Cycling" })).toBeVisible();
  await expect(page.getByRole("img", { name: /^Power curve/ })).toBeVisible();
  // Cycling has no pace curve; running has no power curve.
  await expect(page.getByRole("img", { name: /^Pace curve/ })).toHaveCount(1);
  await expect(page.getByRole("img", { name: /^Power curve/ })).toHaveCount(1);
  await expect(page.getByRole("img", { name: /^Heart-rate zones/ })).toBeVisible();
  await expect(page.getByRole("img", { name: /^Power zones/ })).toBeVisible();
  await expect(page.locator(".chart-legend").first()).toContainText("Zone 1Zone 2Zone 3Zone 4Zone 5");
  await expect(page.locator(".recharts-bar-rectangle").first()).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-training.png`, fullPage: true });

  if (project === "desktop") {
    const chart = page.getByRole("img", { name: /^Power curve/ });
    const box = (await chart.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator(".chart-tip").first()).toContainText(" W");
    const zones = page.getByRole("img", { name: /^Heart-rate zones/ });
    await zones.scrollIntoViewIfNeeded();
    const zoneBox = (await zones.boundingBox())!;
    // Over the first week's bar.
    const barX = zoneBox.x + 44 + (zoneBox.width - 56) / 24;
    await page.mouse.move(barX - 4, zoneBox.y + zoneBox.height / 2);
    await page.mouse.move(barX, zoneBox.y + zoneBox.height / 2 + 2, { steps: 3 });
    await expect(page.locator(".chart-tip").filter({ hasText: "Zone 5" }).first()).toContainText("%");
  }

  await page.getByText("Show as a table, with the activity each best came from").nth(1).click();
  await expect(page.getByRole("row", { name: /^Half marathon/ })).toContainText("1:38:10");
  await expect(page.getByRole("row", { name: /^Half marathon/ })).toContainText("/km");

  await page.getByLabel("Period").selectOption("1y");
  await expect(page.getByText("hours in each zone per month").first()).toBeVisible();
  await noSidewaysScroll(page);
  // The only control on the page chooses the period; nothing can be typed in.
  expect(await page.locator("main input, main textarea").count()).toBe(0);
});

test("health page: baseline bands behind the daily values", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `bands-${project}@example.com`);
  const dates = Array.from({ length: 90 }, (_, index) => new Date(Date.UTC(2026, 8, 4 + index)).toISOString().slice(0, 10));
  const raw = {
    resting_heart_rate: (index: number) => 48 + Math.round(3 * Math.sin(index / 6)) + (index > 82 ? 6 : 0),
    hrv_rmssd: (index: number) => (index % 11 === 0 ? null : 62 + Math.round(9 * Math.cos(index / 5))),
    weight: (index: number) => (index % 3 === 0 ? null : Number((73.5 - index * 0.02 + 0.3 * Math.sin(index)).toFixed(1))),
  };
  const series = (value: (index: number) => number | null) =>
    dates.map((date, index) => {
      const recent = dates.slice(Math.max(0, index - 6), index + 1).flatMap((_, offset) => value(Math.max(0, index - 6) + offset) ?? []);
      const base = dates.slice(Math.max(0, index - 34), Math.max(0, index - 6)).flatMap((_, offset) => value(Math.max(0, index - 34) + offset) ?? []);
      const mean = (values: number[]) => values.reduce((sum, item) => sum + item, 0) / values.length;
      const sd = base.length >= 10 ? Math.sqrt(base.reduce((sum, item) => sum + (item - mean(base)) ** 2, 0) / (base.length - 1)) : null;
      return { date, value: value(index), recentAvg: recent.length >= 3 ? Number(mean(recent).toFixed(2)) : null, usualLow: sd === null ? null : Number((mean(base) - sd).toFixed(2)), usualHigh: sd === null ? null : Number((mean(base) + sd).toFixed(2)) };
    });
  const trend = (unit: string, value: (index: number) => number | null, status: string) => {
    const rows = series(value);
    const last = rows.at(-1)!;
    const latest = rows.findLast((row) => row.value !== null)!;
    return { unit, latest: { date: latest.date, value: latest.value }, recentAvg: last.recentAvg, recentDaysWithData: 7, baselineAvg: (last.usualLow! + last.usualHigh!) / 2, baselineDaysWithData: 28, usualLow: last.usualLow, usualHigh: last.usualHigh, delta: 0, deltaPct: 0, status, series: rows };
  };
  const daily = (value: (index: number) => number | null) => dates.flatMap((date, index) => (value(index) === null ? [] : [{ date, value: value(index), min: null, max: null, avg: null, readings: 1, source: "garmin" }]));
  await page.route("**/api/data/metrics**", (route) =>
    route.fulfill({ json: { from: dates[0], to: dates.at(-1), metrics: { resting_heart_rate: daily(raw.resting_heart_rate), hrv_rmssd: daily(raw.hrv_rmssd), weight: daily(raw.weight), steps: [] } } }),
  );
  await page.route("**/api/data/training/metric-trends**", (route) =>
    route.fulfill({
      json: {
        from: dates[0],
        to: dates.at(-1),
        recentDays: 7,
        baselineDays: 28,
        metrics: { resting_heart_rate: trend("/min", raw.resting_heart_rate, "above_usual_range"), hrv_rmssd: trend("ms", raw.hrv_rmssd, "within_usual_range"), weight: trend("kg", raw.weight, "within_usual_range") },
      },
    }),
  );
  await page.route("**/api/data/sleep**", (route) => route.fulfill({ json: { from: dates.at(-30), to: dates.at(-1), nights: [] } }));

  await page.getByRole("link", { name: "Health" }).click();
  for (const title of ["Resting heart rate", "Heart-rate variability", "Weight"]) {
    await expect(page.getByRole("img", { name: new RegExp(`^${title}`) })).toBeVisible();
  }
  const first = page.locator(".card").filter({ has: page.getByRole("img", { name: /^Resting heart rate/ }) });
  await expect(first.locator(".chart-legend")).toContainText("Resting heart rate7-day averageUsual range");
  await expect(first.locator(".recharts-area-area")).toBeVisible();
  await expect(first.locator(".recharts-line-curve")).toHaveCount(2);
  await expect(first).toContainText("is above your usual range");
  await expect(page.getByText("is within your usual range")).toHaveCount(2);
  // Descriptive wording only.
  await expect(page.locator("main")).not.toContainText(/abnormal|diagnos|risk/i);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-health-bands.png`, fullPage: true });

  if (project === "desktop") {
    const chart = page.getByRole("img", { name: /^Resting heart rate/ });
    const box = (await chart.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
    await expect(page.locator(".chart-tip").first()).toContainText("Usual range");
  }
});

test("activity page: exercises and sets of a strength workout", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `strength-${project}@example.com`);
  await allowStorage(page, ["activity"]);
  await page.getByRole("link", { name: "Data sources" }).click();
  await page.getByLabel("Choose files").setInputFiles(path.resolve("fixtures/strength.fit"));
  await expect(page.getByRole("row", { name: /strength\.fit/ })).toContainText("Imported");

  await page.getByRole("link", { name: "Activities", exact: true }).click();
  await page.getByRole("link", { name: "Training, strength training" }).click();
  await expect(page.getByRole("heading", { name: "Exercises" })).toBeVisible();
  for (const name of ["Barbell back squat", "Barbell bench press", "Pull up", "Plank"]) await expect(page.getByRole("heading", { level: 3, name })).toBeVisible();
  const squat = page.locator(".exercise").filter({ hasText: "Barbell back squat" });
  await expect(squat.getByRole("row")).toHaveCount(4);
  await expect(squat.getByRole("row").nth(2)).toContainText("100 kg");
  await expect(page.locator(".exercise").filter({ hasText: "Barbell bench press" })).toContainText("72.5 kg");
  await expect(page.locator(".exercise").filter({ hasText: "Plank" })).toContainText("1:15");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-strength.png`, fullPage: true });
  expect(await page.locator("main input, main textarea, main select").count()).toBe(0);
});
