import path from "node:path";
import { expect, test } from "@playwright/test";
import { allowStorage, noSidewaysScroll, signIn, openMenu, openSettings } from "./helpers.js";

const SHOTS = "test-results/screens";

test("upload a FIT file and see it on the dashboard and in detail", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `upload-${project}@example.com`);
  await allowStorage(page, ["activity"]);

  await expect(page.getByRole("heading", { name: "Welcome to Supabody" })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/${project}-empty.png`, fullPage: true });
  await page.getByRole("link", { name: "Upload activity files" }).click();
  await expect(page.getByRole("heading", { name: "Data sources" })).toBeVisible();

  await page.getByLabel("Choose files").setInputFiles(path.resolve("fixtures/ride.fit"));
  await expect(page.getByRole("status")).toContainText("1 file received");
  await expect(page.getByRole("row", { name: /ride\.fit/ })).toContainText("Imported");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-sources.png`, fullPage: true });

  // The same file again is recognised, not duplicated.
  await page.getByLabel("Choose files").setInputFiles(path.resolve("fixtures/ride.fit"));
  await expect(page.getByRole("status")).toContainText("already imported");

  await openMenu(page, "Today");
  await expect(page.getByRole("heading", { name: "Recent activities" })).toBeVisible();
  await expect(page.getByText("No training load yet.")).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-overview.png`, fullPage: true });

  await openMenu(page, "Activities");
  await page.getByLabel("Sport").selectOption("running");
  await expect(page.getByText("No running activities.")).toBeVisible();
  await page.getByLabel("Sport").selectOption("cycling");
  await page.getByRole("link", { name: "Cycling, road" }).click();

  await expect(page.getByRole("heading", { level: 1, name: "Cycling, road" })).toBeVisible();
  await expect(page.getByText("45:00").first()).toBeVisible();
  await expect(page.getByRole("img", { name: /Heart rate/ })).toBeVisible();
  await expect(page.getByRole("img", { name: /Power/ })).toBeVisible();
  await expect(page.locator(".recharts-line-curve, .recharts-area-curve").first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Laps" })).toBeVisible();
  await expect(page.getByRole("row")).not.toHaveCount(0);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-activity.png`, fullPage: true });

  // Hovering shows the reading under the pointer.
  if (project === "desktop") {
    const chart = page.getByRole("img", { name: /Heart rate/ });
    const box = (await chart.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator(".chart-tip").first()).toContainText("bpm");
  }

  // Nothing on these pages lets the user type in health data.
  expect(await page.locator("main input:not([type=file]), main textarea").count()).toBe(0);
});

test("health and assistant pages explain themselves when empty", async ({ page }, testInfo) => {
  await signIn(page, `empty-${testInfo.project.name}@example.com`);
  await openMenu(page, "Progress");
  await expect(page.getByRole("heading", { name: "Nothing to show yet" })).toBeVisible();
  await openSettings(page, "Assistant");
  await expect(page.getByTestId("mcp-url")).toHaveText(/^http:\/\/localhost:\d+\/mcp$/);
  await expect(page.getByRole("heading", { name: "ChatGPT", exact: true })).toBeVisible();
  // One click for Claude: its "add connector" form opens with this server's address filled in.
  const claude = new URL((await page.getByTestId("claude-link").getAttribute("href"))!);
  expect(claude.origin + claude.pathname).toBe("https://claude.ai/customize/connectors");
  expect(claude.searchParams.get("connectorUrl")).toMatch(/^http:\/\/localhost:\d+\/mcp$/);
  await expect(page.getByText(/^codex mcp add supabody --url http:\/\/localhost:\d+\/mcp$/)).toBeVisible();
  await expect(page.getByText(/^gemini mcp add --transport http supabody http/)).toBeVisible();
  const plugin = await page.request.get("/plugins/supabody-claude.zip");
  expect(plugin.headers()["content-type"]).toBe("application/zip");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-assistant.png`, fullPage: true });
});

test("data sources: connect with a key, update, disconnect", async ({ page }, testInfo) => {
  await signIn(page, `sources-${testInfo.project.name}@example.com`);
  // The provider is simulated here; the server's adapters have their own tests.
  let connection: null | Record<string, unknown> = null;
  await page.route("**/api/connections**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/connections") {
      return route.fulfill({
        json: {
          providers: [
            {
              id: "intervals_icu",
              name: "Intervals.icu",
              description: "Activities and wellness data from Intervals.icu.",
              methods: [{ mode: "personal", kind: "api_key", fields: [{ name: "apiKey", label: "API key", help: "From your Intervals.icu settings.", secret: true }] }],
              connection,
            },
            { id: "garmin", name: "Garmin", description: "Activities and health data from Garmin Connect.", methods: [], connection: null },
          ],
        },
      });
    }
    if (request.method() === "POST" && url.pathname.endsWith("/personal")) {
      if (request.postDataJSON().apiKey !== "good-key") return route.fulfill({ status: 400, json: { error: "invalid_credentials", message: "Intervals.icu did not accept this key." } });
      connection = { mode: "personal", status: "active", statusDetail: null, lastSyncedAt: null, connectedAt: new Date().toISOString() };
      return route.fulfill({ json: { ok: true } });
    }
    if (request.method() === "DELETE") connection = null;
    return route.fulfill({ json: { ok: true } });
  });

  await openSettings(page, "Data sources");
  const garmin = page.getByRole("region", { name: "Garmin" });
  await expect(garmin).toContainText("Not available on this server.");
  const intervals = page.getByRole("region", { name: "Intervals.icu" });
  await intervals.getByLabel("API key").fill("bad-key");
  await intervals.getByRole("button", { name: "Connect Intervals.icu" }).click();
  await expect(intervals.getByRole("alert")).toHaveText("Intervals.icu did not accept this key.");
  await intervals.getByLabel("API key").fill("good-key");
  await intervals.getByRole("button", { name: "Connect Intervals.icu" }).click();
  await expect(intervals).toContainText("Connected");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-connected.png`, fullPage: true });
  await intervals.getByRole("button", { name: "Update now" }).click();
  await expect(intervals.getByRole("status")).toContainText("Update started");
  await intervals.getByRole("button", { name: "Disconnect", exact: true }).click();
  await intervals.getByRole("button", { name: "Disconnect Intervals.icu" }).click();
  await expect(intervals.getByLabel("API key")).toBeVisible();
});

test("charts: training load and health trends", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `charts-${project}@example.com`);
  // Months of history are simulated; the numbers themselves are covered by the server's tests.
  const dates = Array.from({ length: 90 }, (_, index) => new Date(Date.UTC(2026, 8, 4 + index)).toISOString().slice(0, 10));
  let fitness = 40;
  let fatigue = 40;
  const days = dates.map((date, index) => {
    const trainingStress = index % 7 === 0 ? 0 : 50 + 40 * Math.sin(index / 3) + (index % 7 === 6 ? 80 : 0);
    const form = fitness - fatigue;
    fitness += (trainingStress - fitness) / 42;
    fatigue += (trainingStress - fatigue) / 7;
    return { date, trainingStress: Math.round(trainingStress), fitness: Number(fitness.toFixed(1)), fatigue: Number(fatigue.toFixed(1)), form: Number(form.toFixed(1)) };
  });
  const daily = (value: (index: number) => number, skip = 0) =>
    dates.flatMap((date, index) => (skip && index % skip === 0 ? [] : [{ date, value: value(index), min: null, max: null, avg: null, readings: 1, source: "garmin" }]));
  await page.route("**/api/data/training-load**", (route) =>
    route.fulfill({ json: { from: dates[0], to: dates.at(-1), days, bySport: [{ sport: "running", count: 4, distanceM: 41_200, movingTimeS: 13_500, trainingStress: 260 }, { sport: "cycling", count: 2, distanceM: 95_000, movingTimeS: 12_600, trainingStress: 190 }] } }),
  );
  await page.route("**/api/data/activities?**", (route) =>
    route.fulfill({ json: { total: 61, activities: [{ id: "00000000-0000-4000-8000-000000000001", name: "Morning run", sport: "running", subSport: "generic", startAt: "2026-12-02T06:00:00Z", endAt: "2026-12-02T07:00:00Z", localDate: "2026-12-02", utcOffsetSeconds: 7200, source: "garmin", entryMethod: "device", elapsedTimeS: 3600, movingTimeS: 3540, distanceM: 11_800, elevationGainM: 80, avgHrBpm: 148, maxHrBpm: 171, avgPowerW: null, normalizedPowerW: null, avgSpeedMps: 3.33, energyKcal: 780, trainingStress: 71.2, trainingStressMethod: "heart_rate", intensityFactor: 0.84 }] } }),
  );
  await page.route("**/api/data/metrics**", (route) =>
    route.fulfill({
      json: {
        from: dates[0],
        to: dates.at(-1),
        metrics: {
          resting_heart_rate: daily((index) => 48 + Math.round(3 * Math.sin(index / 6))),
          hrv_rmssd: daily((index) => 62 + Math.round(9 * Math.cos(index / 5)), 11),
          weight: daily((index) => Number((73.5 - index * 0.02 + 0.3 * Math.sin(index)).toFixed(1)), 3),
          steps: daily((index) => 6500 + ((index * 2311) % 9000)),
        },
      },
    }),
  );
  await page.route("**/api/data/sleep**", (route) =>
    route.fulfill({
      json: {
        from: dates.at(-30),
        to: dates.at(-1),
        nights: dates.slice(-30).map((date, index) => ({ id: `n${index}`, date, startAt: `${date}T21:30:00Z`, endAt: `${date}T05:30:00Z`, isNap: false, inBedS: 28_800, asleepS: 24_000 + ((index * 977) % 5400), deepS: 5000, lightS: 14_000, remS: 6000, awakeS: 1500, efficiencyPct: 90, score: 78 + (index % 9), source: "garmin" })),
      },
    }),
  );

  await page.reload();
  // Today: the three numbers in words, the week so far, and the latest activities.
  const fitnessCard = page.getByRole("region", { name: "Fitness" });
  for (const label of ["Fitness", "Tiredness", "Freshness"]) await expect(fitnessCard.locator(".stat-label").getByText(label, { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "This week" }).locator(".stat").filter({ hasText: "Sessions" })).toContainText("6");
  await expect(page.getByText("All 61 activities")).toBeVisible();
  await expect(page.getByRole("region", { name: "How you are today" })).toContainText("Not enough data yet");
  // The chart is under Progress.
  await fitnessCard.getByRole("link", { name: "See how it changed" }).click();
  await expect(page).toHaveURL(/\/progress#fitness$/);
  await expect(page.getByRole("img", { name: /Training load/ })).toBeVisible();
  await expect(page.locator(".chart-legend").first()).toContainText("FitnessTirednessFreshness");
  await expect(page.getByRole("region", { name: "Fitness" }).locator(".recharts-line-curve")).toHaveCount(3);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-load.png`, fullPage: true });

  await openSettings(page, "Profile");
  await page.getByLabel("Units").selectOption("imperial");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByRole("status")).toHaveText("Profile saved.");

  await openMenu(page, "Progress");
  for (const title of ["Resting heart rate", "Heart-rate variability", "Steps", "Sleep"]) {
    await expect(page.getByRole("img", { name: new RegExp(`^${title}`) })).toBeVisible();
  }
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-health.png`, fullPage: true });
  await openMenu(page, "Today");
  await expect(page.getByRole("region", { name: "This week" })).toContainText("84.6 mi");
});

test("data sources: the real server offers Garmin and Intervals.icu with a personal key", async ({ page }, testInfo) => {
  await signIn(page, `real-sources-${testInfo.project.name}@example.com`);
  await page.goto("/settings/data-sources");
  await expect(page.getByRole("heading", { name: "Garmin" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Intervals.icu" })).toBeVisible();
  await expect(page.getByText("not available on this server")).toHaveCount(0);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-sources-real.png`, fullPage: true });
});

test("a file goes up in parts and survives a dropped part", async ({ page }, testInfo) => {
  await signIn(page, `parts-${testInfo.project.name}@example.com`);
  await allowStorage(page, ["activity"]);
  // Make the parts small, so this 80 KB file takes several, as a gigabyte export does with real ones.
  await page.route("**/api/imports/uploads", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), partBytes: 16 * 1024 } });
  });
  // Drop the second part once, as a flaky connection would.
  let parts = 0;
  await page.route(/\/api\/imports\/uploads\/[^/]+\?offset=/, (route) => (++parts === 2 ? route.abort("connectionreset") : route.continue()));

  await page.goto("/settings/data-sources");
  await page.getByLabel("Choose files").setInputFiles(path.resolve("fixtures/ride.fit"));
  await expect(page.getByRole("status")).toContainText("1 file received");
  await expect(page.getByRole("row", { name: /ride\.fit/ })).toContainText("Imported");
  // Five parts (80 KB in 16 KB pieces), plus the one sent again.
  expect(parts).toBe(6);
});
