import { expect, test } from "@playwright/test";
import { noSidewaysScroll, openMenu, openSettings, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";
const MENU = [
  ["Today", /\/$/],
  ["Activities", /\/activities$/],
  ["Plan", /\/plan$/],
  ["Progress", /\/progress$/],
  ["Nutrition", /\/nutrition$/],
] as const;

test("the menu: five screens and Settings, on the left or along the bottom", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `menu-${project}@example.com`);

  const menu = page.getByRole("navigation", { name: "Main" });
  await expect(menu.getByRole("link")).toHaveCount(MENU.length);
  const box = (await menu.boundingBox())!;
  const viewport = page.viewportSize()!;
  if (project === "phone") {
    // A tab bar along the bottom of the screen.
    expect(box.y + box.height).toBeCloseTo(viewport.height, 0);
    expect(box.width).toBeCloseTo(viewport.width, 0);
  } else {
    // A column on the left: the items one below the other.
    expect(box.x).toBeLessThan(40);
    const [first, second] = [(await menu.getByRole("link").nth(0).boundingBox())!, (await menu.getByRole("link").nth(1).boundingBox())!];
    expect(second.x).toBe(first.x);
    expect(second.y).toBeGreaterThan(first.y);
  }

  for (const [item, url] of MENU) {
    await openMenu(page, item);
    await expect(page).toHaveURL(url);
    await expect(menu.getByRole("link", { name: item, exact: true })).toHaveAttribute("aria-current", "page");
    await noSidewaysScroll(page);
  }

  for (const tab of ["Profile", "Data sources", "Assistant", "Privacy and data"] as const) {
    await openSettings(page, tab);
    await expect(page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: tab, exact: true })).toHaveAttribute("aria-current", "page");
  }
  await page.screenshot({ path: `${SHOTS}/${project}-menu.png` });

  // Signing out is in the left menu on wide screens and under Settings on phones.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByLabel("Email address")).toBeVisible();
});

test("old addresses lead to where their content went", async ({ page }, testInfo) => {
  await signIn(page, `moved-${testInfo.project.name}@example.com`);
  for (const [from, to] of [
    ["/training", /\/progress#bests$/],
    ["/health", /\/progress#recovery$/],
    ["/body", /\/progress#body$/],
    ["/calendar", /\/plan$/],
    ["/connections", /\/settings\/data-sources$/],
    ["/assistant", /\/settings\/assistant$/],
    ["/profile", /\/settings\/profile$/],
    ["/privacy", /\/settings\/privacy$/],
    ["/settings", /\/settings\/profile$/],
  ] as const) {
    await page.goto(from);
    await expect(page, from).toHaveURL(to);
  }
});

test("progress shows a runner running, not power", async ({ page }, testInfo) => {
  await signIn(page, `progress-runner-${testInfo.project.name}@example.com`);
  const pace = [[400, 92], [1000, 251], [5000, 1390], [10000, 2890]];
  await page.route("**/api/data/training/best-efforts**", (route) =>
    route.fulfill({
      json: {
        from: "2026-09-04",
        to: "2026-12-02",
        sports: [{ sport: "running", activities: 24, power: [], pace: pace.map(([distanceM, timeS]) => ({ distanceM, timeS, speedMps: Number((distanceM! / timeS!).toFixed(3)), activityId: "00000000-0000-4000-8000-000000000001", date: "2026-11-10" })) }],
      },
    }),
  );
  await page.route("**/api/data/training/zones**", (route) => {
    const periods = Array.from({ length: 6 }, (_, index) => ({ start: `2026-${String(7 + index).padStart(2, "0")}-01`, activities: 8, hrZoneSeconds: [9000, 12000, 3600, 1200, 300], powerZoneSeconds: null }));
    return route.fulfill({ json: { from: "2026-07-01", to: "2026-12-02", bucket: "month", sport: null, periods } });
  });

  await openMenu(page, "Progress");
  await expect(page.getByRole("img", { name: /^Pace curve/ })).toBeVisible();
  await expect(page.getByRole("img", { name: /^Heart-rate zones/ })).toBeVisible();
  await expect(page.getByRole("img", { name: /^Power curve/ })).toHaveCount(0);
  await expect(page.getByRole("img", { name: /^Power zones/ })).toHaveCount(0);
  // Nothing about lifting, recovery or the body either: none was recorded.
  await expect(page.getByRole("region", { name: "Strength" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Body" })).toHaveCount(0);
  await noSidewaysScroll(page);
});
