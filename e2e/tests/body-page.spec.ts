import { expect, test } from "@playwright/test";
import { noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";

test("body page: weight, single readings, each tape site over time, active energy and the activity credit, read-only", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `body-page-${project}@example.com`);

  // The numbers are covered by the server's tests; here a few months of readings are simulated.
  const dates = Array.from({ length: 90 }, (_, index) => new Date(Date.UTC(2026, 8, 4 + index)).toISOString().slice(0, 10));
  const weight = (index: number) => Number((82 - index * 0.05 + 0.5 * Math.sin(index * 1.7)).toFixed(1));
  let trendKg = weight(0);
  const series = dates.flatMap((date, index) => {
    trendKg += 0.1 * (weight(index) - trendKg);
    return index % 4 === 3 ? [] : [{ date, kg: weight(index), trendKg: Number(trendKg.toFixed(2)) }];
  });
  const last = series.at(-1)!;
  let weightUnit = "kg";
  let lengthUnit = "cm";
  await page.route("**/api/data/body/weight-trend**", (route) =>
    route.fulfill({
      json: {
        range: new URL(route.request().url()).searchParams.get("range") ?? "90d",
        from: dates[0],
        to: dates.at(-1),
        unit: "kg",
        daysWithReadings: series.length,
        latest: { date: last.date, kg: last.kg },
        trendKg: last.trendKg,
        weeklyRateKg: -0.35,
        change: { kg: Number((last.kg - series[0]!.kg).toFixed(2)), from: { date: series[0]!.date, kg: series[0]!.kg } },
        min: { date: dates[86], kg: 77.3 },
        max: { date: dates[1], kg: 82.4 },
        sinceFirst: null,
        target: { targetKg: 75, remainingKg: 2.6, direction: "lose", progressPercent: 63 },
        seriesBy: "day",
        series,
        preferredUnit: weightUnit,
      },
    }),
  );
  const readings = series
    .slice(-24)
    .reverse()
    .map((point, index) => ({ date: point.date, localTime: index % 5 === 0 ? "21:40" : "07:05", kg: point.kg, note: index === 1 ? "after a long run" : null, source: index % 6 === 2 ? "garmin" : "assistant" }));
  await page.route("**/api/data/body/history/weights**", (route) => route.fulfill({ json: { from: dates[0], to: dates.at(-1), unit: "kg", preferredUnit: weightUnit, truncated: false, readings } }));
  const site = (code: string, label: string, start: number, step: number, count: number) => ({
    code,
    label,
    entries: Array.from({ length: count }, (_, index) => ({ date: dates[index * Math.floor(88 / Math.max(1, count - 1))]!, cm: Number((start + step * index + 0.3 * Math.sin(index)).toFixed(1)) })),
  });
  const tapeCalls: string[] = [];
  await page.route("**/api/data/body/history/tape**", (route) => {
    const days = new URL(route.request().url()).searchParams.get("days") ?? "365";
    tapeCalls.push(days);
    const sites = [site("waist_circumference", "Waist", 86, -0.4, 12), site("hip_circumference", "Hips", 100, -0.15, 12), site("upper_arm_circumference", "Upper arm", 34.5, 0, 1), site("thigh_circumference", "Thigh", 56.5, 0.2, 3)];
    return route.fulfill({ json: { from: "2025-12-03", to: "2026-12-02", unit: "cm", preferredUnit: lengthUnit, sites: days === "90" ? sites.slice(0, 1) : sites } });
  });
  await page.route("**/api/data/body/history/active-energy**", (route) =>
    route.fulfill({
      json: {
        from: dates[60],
        to: dates.at(-1),
        activityCredit: { percent: 50, since: dates[75] },
        days: dates.slice(60).flatMap((date, index) => {
          if (index % 4 === 1) return [];
          const burnedKcal = 320 + ((index * 97) % 420);
          const creditPercent = index >= 15 ? 50 : 100;
          return [{ date, burnedKcal, countedKcal: Math.round((burnedKcal * creditPercent) / 100), creditPercent, source: index % 7 === 0 ? "workouts" : "garmin" }];
        }),
      },
    }),
  );

  await page.getByRole("link", { name: "Body", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Body" })).toBeVisible();
  await expect(page.getByText(/Nothing can be typed in here by hand/)).toBeVisible();

  // Weight with its smoothed trend and the target weight.
  const trend = page.getByRole("region", { name: "Body weight trend" });
  await expect(trend.getByRole("img", { name: /^Weight and trend\. kg, per day/ })).toBeVisible();
  await expect(trend.locator(".recharts-line-curve")).toHaveCount(2);
  await expect(trend.locator(".stat").filter({ hasText: "Target" })).toContainText("75.0 kg");
  await expect(trend.locator(".stat").filter({ hasText: "Target" })).toContainText("2.6 kg to lose");

  // Single readings, newest first, with notes and where they came from.
  const list = page.getByRole("region", { name: "Weight readings" });
  await expect(list.getByRole("row")).toHaveCount(11);
  await expect(list.getByRole("row").nth(1)).toContainText(`${readings[0]!.kg.toFixed(1)} kg`);
  await expect(list.getByRole("row").nth(2)).toContainText("after a long run");
  await list.getByRole("button", { name: "Show all 24 readings" }).click();
  await expect(list.getByRole("row")).toHaveCount(25);
  await list.getByRole("button", { name: "Show the newest 10 only" }).click();
  await expect(list.getByRole("row")).toHaveCount(11);

  // One small chart per site; a site measured once has no line.
  const tape = page.getByRole("region", { name: "Tape measurements over time" });
  await expect(tape.getByRole("img", { name: /^Waist over time\. cm, 12 days measured/ })).toBeVisible();
  await expect(tape.getByRole("img", { name: /^Hips over time/ })).toBeVisible();
  await expect(tape.getByRole("img", { name: /^Thigh over time\. cm, 3 days measured/ })).toBeVisible();
  await expect(tape.getByRole("group", { name: "Waist" }).locator(".stat")).toContainText("81.");
  await expect(tape.getByRole("group", { name: "Waist" })).toContainText("First in this period: 86.0 cm on ");
  await expect(tape.getByRole("group", { name: "Upper arm" })).toContainText("34.5 cm");
  await expect(tape.getByRole("group", { name: "Upper arm" })).toContainText("Measured once in this period");
  await expect(tape.getByRole("img")).toHaveCount(3);

  // Active energy and the activity credit: shown, explained, not editable.
  const energy = page.getByRole("region", { name: "Active energy" });
  await expect(energy.locator(".stat").filter({ hasText: "Activity credit" })).toContainText("50 %");
  await expect(energy.locator(".stat").filter({ hasText: "Activity credit" })).toContainText("since ");
  await expect(energy.getByRole("img", { name: /^Active energy per day\. kilocalories, last 30 days/ })).toBeVisible();
  await expect(energy.locator(".chart-legend")).toContainText("BurnedCounted against intake");
  await expect(energy).toContainText("It is a setting your assistant changes for you; it cannot be changed here.");
  await expect(energy).toContainText("Days without activity data are left out, not shown as zero.");
  await expect(energy).toContainText("the energy of that day's workouts, Garmin");

  // Read-only: two period pickers and the list's show-all button; nothing edits and nothing judges the numbers.
  await expect(page.locator("main input, main textarea")).toHaveCount(0);
  await expect(page.locator("main select")).toHaveCount(2);
  await expect(page.locator("main button")).toHaveCount(1);
  await expect(page.locator("main")).not.toContainText(/healthy|ideal|overweight|should|earned|good|bad/i);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-body.png`, fullPage: true });

  await tape.getByLabel("Measurement period").selectOption("90");
  await expect(tape.getByRole("img")).toHaveCount(1);
  expect(tapeCalls).toContain("90");

  // The units follow the profile.
  weightUnit = "lb";
  lengthUnit = "in";
  await page.reload();
  await expect(page.getByRole("region", { name: "Weight readings" }).getByRole("row").nth(1)).toContainText(`${(readings[0]!.kg / 0.45359237).toFixed(1)} lb`);
  await expect(page.getByRole("region", { name: "Tape measurements over time" }).getByRole("group", { name: "Upper arm" })).toContainText("13.6 in");
  await expect(page.getByRole("region", { name: "Tape measurements over time" }).getByRole("img", { name: /^Waist over time\. in, / })).toBeVisible();
});

test("body page: the real routes answer an account with nothing recorded, and the page says so", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `body-page-empty-${project}@example.com`);
  expect(await (await page.request.get("/api/data/body/history/tape")).json()).toMatchObject({ sites: [], preferredUnit: "cm" });
  expect(await (await page.request.get("/api/data/body/history/weights")).json()).toMatchObject({ readings: [], preferredUnit: "kg" });
  expect(await (await page.request.get("/api/data/body/history/active-energy")).json()).toMatchObject({ days: [], activityCredit: { percent: 100, since: null } });
  expect((await page.request.get("/api/data/body/history/active-energy?days=500")).status()).toBe(400);
  expect((await page.request.post("/api/data/body/history/weights", { data: { kg: 70 } })).status()).toBe(404);
  await page.getByRole("link", { name: "Body", exact: true }).click();
  await expect(page.getByRole("heading", { name: "No body data yet" })).toBeVisible();
  await expect(page.getByText(/Nothing can be typed in here by hand/)).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-body-empty.png`, fullPage: true });
});
