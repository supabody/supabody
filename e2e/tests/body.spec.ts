import { expect, test } from "@playwright/test";
import { noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";

test("health page: weight trend and body measurements, read-only, in the units chosen on the profile", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `body-${project}@example.com`);

  // The numbers are covered by the server's tests; here a few months of readings are simulated.
  const dates = Array.from({ length: 90 }, (_, index) => new Date(Date.UTC(2026, 8, 4 + index)).toISOString().slice(0, 10));
  const weight = (index: number) => Number((82 - index * 0.05 + 0.5 * Math.sin(index * 1.7)).toFixed(1));
  let trendKg = weight(0);
  const series = dates.flatMap((date, index) => {
    trendKg += 0.1 * (weight(index) - trendKg);
    return index % 4 === 3 ? [] : [{ date, kg: weight(index), trendKg: Number(trendKg.toFixed(2)) }];
  });
  const trend = (range: string) => {
    const shown = range === "7d" ? series.slice(-5) : series;
    return {
      range,
      from: range === "7d" ? dates.at(-7) : dates[0],
      to: dates.at(-1),
      unit: "kg",
      daysWithReadings: shown.length,
      latest: { date: shown.at(-1)!.date, kg: shown.at(-1)!.kg },
      trendKg: shown.at(-1)!.trendKg,
      weeklyRateKg: -0.35,
      change: { kg: Number((shown.at(-1)!.kg - shown[0]!.kg).toFixed(2)), from: { date: shown[0]!.date, kg: shown[0]!.kg } },
      min: { date: dates[86], kg: 77.3 },
      max: { date: dates[1], kg: 82.4 },
      sinceFirst: range === "7d" ? { first: { date: dates[0], kg: 82 }, trendChangeKg: -3.9 } : null,
      target: { targetKg: 75, remainingKg: 2.6, direction: "lose", progressPercent: 63 },
      seriesBy: "day",
      series: shown,
      preferredUnit: "kg",
    };
  };
  let lengthUnit = "cm";
  await page.route("**/api/data/body/weight-trend**", (route) => route.fulfill({ json: trend(new URL(route.request().url()).searchParams.get("range") ?? "90d") }));
  await page.route("**/api/data/body/measurements**", (route) =>
    route.fulfill({
      json: {
        from: "2025-12-03",
        to: "2026-12-02",
        unit: "cm",
        preferredUnit: lengthUnit,
        sites: [
          { code: "waist_circumference", label: "Waist", latest: { date: "2026-12-01", cm: 81.3 }, earliest: { date: "2026-09-04", cm: 86 }, daysMeasured: 12 },
          { code: "hip_circumference", label: "Hips", latest: { date: "2026-12-01", cm: 98.5 }, earliest: { date: "2026-09-04", cm: 100 }, daysMeasured: 12 },
          { code: "upper_arm_circumference", label: "Upper arm", latest: { date: "2026-11-20", cm: 34.5 }, earliest: null, daysMeasured: 1 },
          { code: "thigh_circumference", label: "Thigh", latest: { date: "2026-11-20", cm: 57 }, earliest: { date: "2026-10-01", cm: 56.5 }, daysMeasured: 3 },
        ],
      },
    }),
  );

  await page.getByRole("link", { name: "Health" }).click();
  // Tape measurements alone are enough for the page to show: no other health data exists for this user.
  await expect(page.getByRole("heading", { level: 1, name: "Health" })).toBeVisible();
  const card = page.getByRole("region", { name: "Body weight trend" });
  await expect(card.getByRole("img", { name: /^Weight and trend\. kg, per day/ })).toBeVisible();
  await expect(card.locator(".chart-legend")).toContainText("WeightTrend");
  await expect(card.locator(".recharts-line-curve")).toHaveCount(2);
  await expect(card.locator(".stat").filter({ hasText: "Trend weight" })).toContainText("78.");
  await expect(card.locator(".stat").filter({ hasText: "Rate" })).toContainText("−0.4 kg");
  await expect(card.locator(".stat").filter({ hasText: "Target" })).toContainText("75.0 kg");
  await expect(card.locator(".stat").filter({ hasText: "Target" })).toContainText("2.6 kg to lose");
  await expect(card).toContainText("Lowest 77.3 kg");

  const body = page.getByRole("region", { name: "Body measurements" });
  await expect(body.getByRole("heading", { name: "Body" })).toBeVisible();
  await expect(body.getByRole("row", { name: /^Waist/ })).toContainText("81.3 cm");
  await expect(body.getByRole("row", { name: /^Waist/ })).toContainText("86.0 cm on ");
  await expect(body.getByRole("row", { name: /^Upper arm/ })).toContainText("34.5 cm");
  await expect(body.getByRole("row")).toHaveCount(5);
  // Read-only: the only control is the period picker, and nothing judges the numbers.
  await expect(page.locator("main input, main textarea, main button")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText(/healthy|ideal|overweight|should/i);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-health-body.png`, fullPage: true });

  await card.getByLabel("Weight period").selectOption("7d");
  await expect(card).toContainText(/Since the first reading on .+ \(82\.0 kg\) the trend has changed by −3\.9 kg\./);
  await expect(card).toContainText("over 5 days with a reading");

  // Separate units for weight and for tape measurements are profile data, edited here.
  await page.getByRole("link", { name: "Profile" }).click();
  await expect(page.getByLabel("Body weight in")).toHaveValue("");
  await page.getByLabel("Body weight in").selectOption("lb");
  await page.getByLabel("Body measurements in").selectOption("in");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByRole("status")).toHaveText("Profile saved.");
  const saved = await (await page.request.get("/api/profile")).json();
  expect(saved).toMatchObject({ unitSystem: "metric", weightUnit: "lb", lengthUnit: "in" });
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-profile-units.png`, fullPage: true });

  lengthUnit = "in";
  await page.getByRole("link", { name: "Health" }).click();
  await expect(page.getByRole("region", { name: "Body measurements" }).getByRole("row", { name: /^Waist/ })).toContainText("32.0 in");
});

test("health page: the real weight trend is empty until there is a reading", async ({ page }, testInfo) => {
  await signIn(page, `body-empty-${testInfo.project.name}@example.com`);
  const trend = await (await page.request.get("/api/data/body/weight-trend?range=30d")).json();
  expect(trend).toMatchObject({ range: "30d", daysWithReadings: 0, latest: null, series: [], preferredUnit: "kg" });
  expect(await (await page.request.get("/api/data/body/measurements")).json()).toMatchObject({ sites: [], preferredUnit: "cm" });
  await page.getByRole("link", { name: "Health" }).click();
  await expect(page.getByRole("heading", { name: "No health data yet" })).toBeVisible();
  await expect(page.getByText("body measurements")).toBeVisible();
});
