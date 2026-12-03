import { type Page, expect } from "@playwright/test";
import { latestSignInLink } from "../server-log.js";

/** Signs in through the real emailed link and lands on the overview. */
export async function signIn(page: Page, email: string) {
  await page.goto("/");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Email me a sign-in link" }).click();
  await expect(page.getByRole("status")).toContainText(email);
  await page.goto(await latestSignInLink(email));
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
}

export async function allowStorage(page: Page, categories: string[]) {
  for (const category of categories) {
    const response = await page.request.post("/api/consents", { data: { category, granted: true } });
    expect(response.ok()).toBe(true);
  }
}

export async function noSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

/** Opens one of the five main screens from the menu (left on wide screens, along the bottom on phones). */
export async function openMenu(page: Page, item: "Today" | "Activities" | "Plan" | "Progress" | "Nutrition") {
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: item, exact: true }).click();
}

/** Opens a tab of Settings. */
export async function openSettings(page: Page, tab: "Profile" | "Data sources" | "Assistant" | "Privacy and data") {
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: tab, exact: true }).click();
}
