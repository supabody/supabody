import { expect, test } from "@playwright/test";
import { noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

test("data sources: recent updates show what arrived and why an update failed", async ({ page }, testInfo) => {
  await signIn(page, `runs-${testInfo.project.name}@example.com`);
  // The provider is simulated here; the server's run history has its own tests.
  const run = (minutes: number, fields: Record<string, unknown>) => ({ trigger: "schedule", startedAt: minutesAgo(minutes), finishedAt: minutesAgo(minutes), outcome: "success", records: 0, errorKind: null, message: null, ...fields });
  await page.route("**/api/connections", (route) =>
    route.fulfill({
      json: {
        providers: [
          {
            id: "garmin",
            name: "Garmin",
            description: "Activities and health data from Garmin Connect.",
            methods: [{ mode: "partner", kind: "oauth" }],
            connection: {
              mode: "partner",
              status: "error",
              statusDetail: "The service is limiting requests. Syncing will continue later.",
              lastSyncedAt: minutesAgo(50),
              connectedAt: minutesAgo(3000),
              recentRuns: [
                run(2, { trigger: "push", outcome: "failed", errorKind: "rate_limited", message: "The service is limiting requests. Syncing will continue later. (apis.garmin.com answered 429)" }),
                run(50, { trigger: "push", records: 1432 }),
                run(55, { trigger: "manual", outcome: "skipped", message: "Garmin sends new data by itself as soon as a device syncs. Nothing was fetched." }),
                run(2990, { trigger: "backfill", message: "Asked Garmin for the history from 2026-11-03 to 2026-12-02 (activities, dailies, sleeps, hrv, bodyComps, userMetrics, pulseOx, respiration). Garmin sends it over the next minutes." }),
              ],
            },
          },
          {
            id: "intervals_icu",
            name: "Intervals.icu",
            description: "Activities and wellness data from Intervals.icu.",
            methods: [{ mode: "personal", kind: "api_key", fields: [{ name: "apiKey", label: "API key", secret: true }] }],
            connection: { mode: "personal", status: "active", statusDetail: null, lastSyncedAt: minutesAgo(4), connectedAt: minutesAgo(9000), recentRuns: [run(4, { records: 1 }), run(19, {})] },
          },
        ],
      },
    }),
  );

  await page.goto("/settings/data-sources");
  const garmin = page.getByRole("region", { name: "Garmin" });
  // The newest update failed, so the list is open without a click.
  const garminRuns = garmin.getByRole("listitem");
  await expect(garminRuns).toHaveCount(4);
  await expect(garminRuns.nth(0)).toContainText("Failed");
  await expect(garminRuns.nth(0)).toContainText("Sent by the service");
  await expect(garminRuns.nth(0)).toContainText("apis.garmin.com answered 429");
  await expect(garminRuns.nth(1)).toContainText("1,432 records");
  await expect(garminRuns.nth(2)).toContainText("Nothing fetched");
  await expect(garminRuns.nth(2)).toContainText("Update you asked for");
  await expect(garminRuns.nth(3)).toContainText("Requested");
  await expect(garminRuns.nth(3)).toContainText("Asked Garmin for the history");

  // A healthy connection keeps its list folded away until asked.
  const intervals = page.getByRole("region", { name: "Intervals.icu" });
  await expect(intervals.getByRole("list")).toBeHidden();
  await intervals.getByText("Recent updates").click();
  await expect(intervals.getByRole("listitem").nth(0)).toContainText("1 record");
  await expect(intervals.getByRole("listitem").nth(0)).toContainText("Regular check");
  await expect(intervals.getByRole("listitem").nth(1)).toContainText("Nothing new");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-sync-runs.png`, fullPage: true });
});
