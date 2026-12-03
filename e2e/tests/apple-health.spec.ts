import { expect, test } from "@playwright/test";
import { allowStorage, noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";

test("data sources: an Apple Health sync token is created, shown once, used, replaced and revoked", async ({ page, request }, testInfo) => {
  await signIn(page, `apple-health-${testInfo.project.name}@example.com`);
  await allowStorage(page, ["health_metrics", "body", "nutrition"]);
  await page.goto("/settings/data-sources");
  const card = page.getByRole("region", { name: "Apple Health" });
  await expect(card).toContainText("a Shortcut on your iPhone can send the data");

  await card.getByRole("button", { name: "Create sync token" }).click();
  const shown = card.getByTestId("sync-token");
  await expect(shown).toHaveText(/^ddah_[A-Za-z0-9_-]{43}$/);
  const token = (await shown.textContent())!;
  await expect(card.getByText("Connected")).toBeVisible();
  await expect(card).toContainText("waiting for the shortcut's first run");
  await expect(card).toContainText("not used yet");

  // The steps name the address the shortcut calls.
  await card.getByText("How to set up the shortcut").click();
  const address = (await card.getByTestId("sync-url").textContent())!;
  expect(address).toMatch(/\/api\/apple-health\/sync$/);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-apple-health-token.png`, fullPage: true });

  // What the shortcut does: send two days with the token, without any cookie.
  const today = new Date().toISOString().slice(0, 10);
  const send = (bearer: string) => request.post(address, { headers: { authorization: `Bearer ${bearer}` }, data: { tz: "UTC", days: [{ date: today, active_kcal: 412, steps: 6120, weight_kg: "70,4" }] } });
  const sent = await send(token);
  expect(await sent.json()).toMatchObject({ ok: true, stored: 3 });

  // The token is not shown again after a reload; the update is.
  await page.reload();
  await expect(card.getByText("Recent updates")).toBeVisible();
  await expect(card.getByTestId("sync-token")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(token);
  await card.getByText("Recent updates").click();
  await expect(card.getByRole("listitem").filter({ hasText: "3 values" })).toContainText("The Shortcut sent 1 day.");
  await expect(card).toContainText("last used");

  // Nutrition totals for Apple Health are off until switched on.
  const nutrition = card.getByRole("form", { name: "Nutrition totals for Apple Health" });
  await expect(nutrition.getByLabel("Let my shortcut fetch my daily nutrition totals")).not.toBeChecked();
  await nutrition.getByLabel("Let my shortcut fetch my daily nutrition totals").check();
  await nutrition.getByLabel("Start with").selectOption("7");
  await nutrition.getByRole("button", { name: "Save" }).click();
  await expect(nutrition.getByRole("status")).toHaveText("Saved.");
  await expect(nutrition).toContainText("Nothing has been written to Apple Health yet.");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-apple-health-connected.png`, fullPage: true });

  // Replacing: the old token stops working, the new one is shown once.
  await card.getByRole("button", { name: "Replace token" }).click();
  await expect(card).toContainText("The token in your shortcut stops working at once.");
  await card.getByRole("button", { name: "Replace the token" }).click();
  await expect(card.getByTestId("sync-token")).not.toHaveText(token);
  const replaced = (await card.getByTestId("sync-token").textContent())!;
  expect(replaced).toMatch(/^ddah_/);
  expect((await send(token)).status()).toBe(401);
  expect((await send(replaced)).status()).toBe(200);

  // Revoking disconnects.
  await card.getByRole("button", { name: "Revoke token" }).click();
  await expect(card).toContainText("Revoking disconnects Apple Health");
  await card.getByRole("button", { name: "Revoke and disconnect" }).click();
  await expect(card.getByRole("button", { name: "Create sync token" })).toBeVisible();
  await expect(card.getByTestId("sync-token")).toHaveCount(0);
  expect(await (await send(replaced)).json()).toMatchObject({ ok: false, error: "invalid_token" });
});
