import { expect, test } from "@playwright/test";
import { noSidewaysScroll, signIn, openSettings } from "./helpers.js";

test("sign in, edit profile, manage consent, export and delete", async ({ page }, testInfo) => {
  const email = `e2e-${testInfo.project.name}@example.com`;
  await signIn(page, email);

  await expect(page.getByRole("heading", { name: "Welcome to Supabody" })).toBeVisible();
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

  // Switching a category off deletes its data, so it asks first; keeping it changes nothing.
  await page.getByRole("checkbox", { name: /^Sleep/ }).click();
  const confirm = page.getByRole("dialog", { name: "Switch off sleep?" });
  await expect(confirm).toContainText("deletes every night of sleep");
  await confirm.getByRole("button", { name: "Keep it on" }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByRole("checkbox", { name: /^Sleep/ })).toBeChecked();
  await page.getByRole("checkbox", { name: /^Sleep/ }).click();
  await page.getByRole("dialog", { name: "Switch off sleep?" }).getByRole("button", { name: "Switch off and delete" }).click();
  await expect(page.getByRole("checkbox", { name: /^Sleep/ })).not.toBeChecked();
  await noSidewaysScroll(page);

  const deleteButton = page.getByRole("button", { name: "Delete account" });
  await expect(deleteButton).toBeDisabled();
  await page.getByLabel(`Type ${email} to confirm`).fill(email);
  await deleteButton.click();
  await expect(page.getByRole("heading", { name: "Sign in to Supabody" })).toBeVisible();
});

test("signing out returns to the sign-in page", async ({ page }, testInfo) => {
  await signIn(page, `signout-${testInfo.project.name}@example.com`);
  // On phones signing out is under Settings; on wide screens it is in the left menu as well.
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Supabody" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Sign in to Supabody" })).toBeVisible();
});

test("every page links to the source of the running version (AGPL-3.0, section 13)", async ({ page }, testInfo) => {
  await page.goto("/");
  const link = page.getByRole("contentinfo").getByRole("link", { name: "open source" });
  await expect(link).toHaveAttribute("href", /^https:\/\/github\.com\/supabody\/supabody/);
  await signIn(page, `e2e-source-${testInfo.project.name}@example.com`);
  await expect(page.getByRole("contentinfo").getByRole("link", { name: "Source code" })).toBeVisible();
  await noSidewaysScroll(page);
});

test("the sign-in page fits a desktop window without scrolling", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "phones may scroll");
  await page.goto("/");
  await expect(page.getByLabel("Email address")).toBeVisible();
  await expect(page.getByRole("contentinfo")).toContainText("open source under AGPL-3.0.");
  // The minimum age and the operator's terms, before an account exists.
  await expect(page.getByTestId("sign-in-terms")).toContainText("By continuing, you confirm you are 16 or older and accept the Terms of Service.");
  await expect(page.getByRole("link", { name: "Terms of Service" })).toHaveAttribute("href", "https://legal.example/terms");
  await expect(page.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "https://legal.example/privacy");
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
  // The card sits at the very centre of the window.
  const card = await page.locator('[data-slot="card"]').boundingBox();
  const viewport = page.viewportSize();
  expect(card && viewport).toBeTruthy();
  expect(Math.abs(card!.y + card!.height / 2 - viewport!.height / 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(card!.x + card!.width / 2 - viewport!.width / 2)).toBeLessThanOrEqual(1);
});

test("the sign-in page stays light when the device prefers dark, and the app after it does not", async ({ page }, testInfo) => {
  const colours = async () => {
    await expect(page.getByLabel("Email address")).toBeVisible();
    return Promise.all(
      ['[data-slot="card"]', '[data-slot="input"]', "h1"].map((selector) =>
        page.locator(selector).evaluate((el) => `${getComputedStyle(el).backgroundColor} ${getComputedStyle(el).color}`),
      ),
    );
  };
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  const light = await colours();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.reload();
  expect(await colours()).toEqual(light);

  await signIn(page, `e2e-scheme-${testInfo.project.name}@example.com`);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe("light dark");
});
