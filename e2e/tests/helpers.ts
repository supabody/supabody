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
