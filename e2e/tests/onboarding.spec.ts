import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { type APIRequestContext, expect, test } from "@playwright/test";
import { E2E_URL } from "../playwright.config.js";
import { noSidewaysScroll, signIn } from "./helpers.js";

const SHOTS = "test-results/screens";
const REDIRECT = "https://assistant.example/callback";

/** A bare MCP request, to see whether an access token still opens the door. */
const knock = (request: APIRequestContext, accessToken: string) =>
  request.post(`${E2E_URL}/mcp`, {
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });

test("a new user is guided through the first steps, then sees and disconnects the assistant", async ({ page, playwright }, testInfo) => {
  const project = testInfo.project.name;
  await signIn(page, `onboarding-${project}@example.com`);
  await page.route("https://assistant.example/**", (route) => route.fulfill({ contentType: "text/html", body: "<h1>Back at the assistant</h1>" }));

  const guide = page.getByRole("region", { name: "Getting started" });
  await expect(guide.getByRole("heading", { name: "Welcome to Dynadash" })).toBeVisible();
  await expect(guide).toContainText("None done yet.");
  await expect(guide.getByRole("listitem")).toHaveCount(3);
  await expect(guide.getByText("Done", { exact: true })).toHaveCount(0);
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-first-steps.png`, fullPage: true });

  // Step 1: allow a kind of data to be stored.
  await guide.getByRole("link", { name: "Choose what to store" }).click();
  await expect(page.getByRole("heading", { name: "Privacy and data" })).toBeVisible();
  await page.getByRole("checkbox", { name: /^Activities/ }).click();
  await expect(page.getByRole("checkbox", { name: /^Activities/ })).toBeChecked();
  await page.getByRole("link", { name: "Overview" }).click();
  await expect(guide).toContainText("1 of 3 done.");
  await expect(guide.getByRole("listitem").filter({ hasText: "Choose what Dynadash may store" })).toContainText("Done");
  await expect(guide.getByRole("link", { name: "Choose what to store" })).toHaveCount(0);

  // Step 2: bring in data.
  await guide.getByRole("link", { name: "Upload activity files" }).click();
  await page.getByLabel("Choose files").setInputFiles(path.resolve("fixtures/ride.fit"));
  await expect(page.getByRole("row", { name: /ride\.fit/ })).toContainText("Imported");
  await page.getByRole("link", { name: "Overview" }).click();
  await expect(guide.getByRole("heading", { name: "Finish setting up" })).toBeVisible();
  await expect(guide).toContainText("2 of 3 done.");
  await expect(page.getByRole("heading", { name: "Recent activities" })).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-first-steps-partly.png`, fullPage: true });

  // Step 3: connect an assistant. Nothing is listed before.
  await guide.getByRole("link", { name: "Connect your AI assistant" }).click();
  await expect(page.getByTestId("mcp-url")).toBeVisible();
  await expect(page.getByRole("region", { name: "Connected assistants" })).toHaveCount(0);

  // The assistant registers itself from its own side, without the user's cookies.
  const assistant = await playwright.request.newContext();
  const registered = await assistant.post(`${E2E_URL}/api/auth/oauth2/register`, {
    data: { client_name: "Test Assistant", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
  });
  expect(registered.ok(), await registered.text()).toBe(true);
  const { client_id: clientId } = await registered.json();
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "data:read data:write clinical:read offline_access",
    state: "xyz",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${E2E_URL}/mcp`,
  });
  await page.goto(`/api/auth/oauth2/authorize?${query}`);
  await page.getByRole("button", { name: "Allow" }).click();
  await page.waitForURL(/^https:\/\/assistant\.example\/callback\?/);
  const code = new URL(page.url()).searchParams.get("code")!;
  const exchanged = await assistant.post(`${E2E_URL}/api/auth/oauth2/token`, {
    form: { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${E2E_URL}/mcp` },
  });
  expect(exchanged.ok(), await exchanged.text()).toBe(true);
  const tokens = await exchanged.json();
  expect((await knock(assistant, tokens.access_token)).status()).toBe(200);

  // All three steps are done: the guide is gone, here and after a reload.
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Recent activities" })).toBeVisible();
  await expect(guide).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Recent activities" })).toBeVisible();
  await expect(guide).toHaveCount(0);

  // The assistant is listed with what it may do.
  await page.getByRole("link", { name: "Assistant", exact: true }).click();
  const connected = page.getByRole("region", { name: "Connected assistants" });
  const row = connected.getByRole("listitem", { name: "Test Assistant" });
  await expect(row).toContainText("assistant.example");
  await expect(row).toContainText("Can read and change your data, not clinical readings.");
  await expect(row).toContainText("Connected ");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-connected-assistants.png`, fullPage: true });

  // Disconnecting asks once, then ends the assistant's access at once.
  await row.getByRole("button", { name: "Disconnect" }).click();
  await expect(row).toContainText("has to sign in again");
  await noSidewaysScroll(page);
  await page.screenshot({ path: `${SHOTS}/${project}-disconnect-confirm.png` });
  await row.getByRole("button", { name: "Keep connected" }).click();
  await expect((await knock(assistant, tokens.access_token)).status()).toBe(200);
  await row.getByRole("button", { name: "Disconnect" }).click();
  await row.getByRole("button", { name: "Disconnect Test Assistant" }).click();
  await expect(connected).toHaveCount(0);
  expect((await knock(assistant, tokens.access_token)).status()).toBe(401);
  const refreshed = await assistant.post(`${E2E_URL}/api/auth/oauth2/token`, { form: { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, resource: `${E2E_URL}/mcp` } });
  expect(refreshed.status()).toBe(400);
  await assistant.dispose();

  // A finished guide stays away even though a step is open again.
  await page.getByRole("link", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { name: "Recent activities" })).toBeVisible();
  await expect(guide).toHaveCount(0);
});

test("the guide can be hidden and stays hidden", async ({ page }, testInfo) => {
  await signIn(page, `onboarding-hide-${testInfo.project.name}@example.com`);
  const guide = page.getByRole("region", { name: "Getting started" });
  await expect(guide).toBeVisible();
  await guide.getByRole("button", { name: "Hide this guide" }).click();
  await expect(guide).toHaveCount(0);
  // The plain explanation of how data gets in takes its place while there is nothing to show.
  await expect(page.getByRole("heading", { name: "Welcome to Dynadash" })).toBeVisible();
  await expect(page.getByText("You can get data in three ways:")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Welcome to Dynadash" })).toBeVisible();
  await expect(guide).toHaveCount(0);
});
