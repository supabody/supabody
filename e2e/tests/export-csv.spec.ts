import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";

test("download everything as CSV files from Privacy and data", async ({ page }, testInfo) => {
  const project = testInfo.project.name;
  const email = `export-${project}@example.com`;
  await signIn(page, email);
  await page.getByRole("link", { name: "Privacy and data" }).click();
  await expect(page.getByRole("heading", { name: "Download your data" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Download everything as JSON" })).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-privacy-export.png`, fullPage: true });

  const started = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download everything as CSV files (ZIP)" }).click();
  const download = await started;
  expect(download.suggestedFilename()).toBe("dynadash-export.zip");
  const archive = readFileSync(await download.path());
  // A zip: it starts with a file entry and ends with its directory, and names the files a new account has.
  expect(archive.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
  expect(archive.subarray(-22, -18).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(true);
  for (const name of ["export_info.csv", "account.csv", "profile.csv", "README.txt"]) expect(archive.includes(Buffer.from(name))).toBe(true);

  // Signed out, the same address gives nothing away.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Dynadash" })).toBeVisible();
  expect((await page.request.get("/api/account/export-csv")).status()).toBe(401);
});
