import { expect, test } from "@playwright/test";
import { noSidewaysScroll, signIn, openSettings } from "./helpers.js";

test("sign in, edit profile, manage consent, export and delete", async ({ page }, testInfo) => {
  const email = `e2e-${testInfo.project.name}@example.com`;
  await signIn(page, email);

  await expect(page.getByRole("heading", { name: "Welcome to Dynadash" })).toBeVisible();
  await noSidewaysScroll(page);
  await openSettings(page, "Profile");
  await expect(page.getByRole("heading", { name: "Profile" })).toBeVisible();
  await noSidewaysScroll(page);

  await page.getByLabel("Name", { exact: true }).fill("Ada Lovelace");
  await page.getByLabel("Date of birth").fill("1990-12-10");
  await page.getByLabel("Country (two-letter code)").fill("de");
  await page.getByLabel("Time zone").selectOption("Europe/Berlin");
  await page.getByLabel("Units").selectOption("imperial");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByRole("status")).toHaveText("Profile saved.");

  await page.reload();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Ada Lovelace");
  await expect(page.getByLabel("Country (two-letter code)")).toHaveValue("DE");
  await expect(page.getByLabel("Time zone")).toHaveValue("Europe/Berlin");
  await expect(page.getByLabel("Units")).toHaveValue("imperial");

  await openSettings(page, "Privacy and data");
  const sleep = page.getByRole("checkbox", { name: /^Sleep/ });
  await expect(sleep).not.toBeChecked();
  // click(), not check(): the box is controlled and re-renders a tick after the click.
  await sleep.click();
  await expect(sleep).toBeChecked();
  await page.reload();
  await expect(page.getByRole("checkbox", { name: /^Sleep/ })).toBeChecked();

  const exported = await (await page.request.get("/api/account/export")).json();
  expect(exported.profile.displayName).toBe("Ada Lovelace");
  expect(exported.consentHistory).toHaveLength(1);

  const deleteButton = page.getByRole("button", { name: "Delete account" });
  await expect(deleteButton).toBeDisabled();
  await page.getByLabel(`Type ${email} to confirm`).fill(email);
  await deleteButton.click();
  await expect(page.getByRole("heading", { name: "Sign in to Dynadash" })).toBeVisible();
});

test("signing out returns to the sign-in page", async ({ page }, testInfo) => {
  await signIn(page, `signout-${testInfo.project.name}@example.com`);
  // On phones signing out is under Settings; on wide screens it is in the left menu as well.
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Dynadash" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Sign in to Dynadash" })).toBeVisible();
});

test("every page links to the source of the running version (AGPL-3.0, section 13)", async ({ page }, testInfo) => {
  await page.goto("/");
  const link = page.getByRole("contentinfo").getByRole("link", { name: "Source code" });
  await expect(link).toHaveAttribute("href", /^https:\/\/github\.com\/dynadashcom\/dynadash/);
  await signIn(page, `e2e-source-${testInfo.project.name}@example.com`);
  await expect(page.getByRole("contentinfo").getByRole("link", { name: "Source code" })).toBeVisible();
  await noSidewaysScroll(page);
});
