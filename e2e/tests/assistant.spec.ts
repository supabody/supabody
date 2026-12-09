import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { E2E_URL } from "../playwright.config.js";
import { latestSignInLink } from "../server-log.js";
import { noSidewaysScroll } from "./helpers.js";

const REDIRECT = "https://assistant.example/callback";

test("an assistant connects: sign in, choose what it may do, return with a code", async ({ page, playwright }, testInfo) => {
  const email = `assistant-${testInfo.project.name}@example.com`;
  // Stand-in for the assistant's own site, where the user ends up afterwards.
  await page.route("https://assistant.example/**", (route) => route.fulfill({ contentType: "text/html", body: "<h1>Back at the assistant</h1>" }));

  const registered = await page.request.post("/api/auth/oauth2/register", {
    data: { client_name: "Test Assistant", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
  });
  expect(registered.ok()).toBe(true);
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

  // Not signed in yet: the assistant's request leads to the sign-in page and survives the emailed link.
  await page.goto(`/api/auth/oauth2/authorize?${query}`);
  await expect(page).toHaveURL(/\/login\?/);
  await expect(page.getByRole("heading", { name: "Connect your assistant to Supabody" })).toBeVisible();
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Continue with email" }).click();
  await expect(page.getByRole("status")).toContainText(email);
  await page.goto(await latestSignInLink(email));

  await expect(page.getByRole("heading", { name: "Connect Test Assistant to Supabody?" })).toBeVisible();
  await expect(page.getByText("assistant.example", { exact: true })).toBeVisible();
  await expect(page.getByText("Read your data")).toBeVisible();
  await expect(page.getByText(/sent to the company that runs it/)).toBeVisible();
  await noSidewaysScroll(page);
  await page.screenshot({ path: `test-results/screens/${testInfo.project.name}-consent.png`, fullPage: true });

  // Clinical readings start switched off and stay off here; changing data stays on.
  await expect(page.getByRole("checkbox", { name: /Read clinical readings/ })).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Add and change data/ })).toBeChecked();
  await page.getByRole("button", { name: "Allow" }).click();

  await page.waitForURL(/^https:\/\/assistant\.example\/callback\?/);
  const back = new URL(page.url());
  expect(back.searchParams.get("state")).toBe("xyz");
  const code = back.searchParams.get("code");
  expect(code).toBeTruthy();

  // The assistant's own server redeems the code; it has none of the user's cookies.
  const assistant = await playwright.request.newContext();
  const exchanged = await assistant.post(`${E2E_URL}/api/auth/oauth2/token`, {
    form: { grant_type: "authorization_code", code: code!, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${E2E_URL}/mcp` },
  });
  expect(exchanged.ok(), await exchanged.text()).toBe(true);
  const tokens = await exchanged.json();
  expect(tokens.scope.split(" ").sort()).toEqual(["data:read", "data:write", "offline_access"]);
  await assistant.dispose();

  const consents = await (await page.request.get(`${E2E_URL}/api/consents`)).json();
  expect(consents.consents.find((consent: { category: string }) => consent.category === "assistant_access").granted).toBe(true);
});

test("denying sends the user back without a code", async ({ page }, testInfo) => {
  const email = `deny-${testInfo.project.name}@example.com`;
  await page.route("https://assistant.example/**", (route) => route.fulfill({ contentType: "text/html", body: "<h1>Back at the assistant</h1>" }));
  const registered = await page.request.post("/api/auth/oauth2/register", {
    data: { client_name: "Test Assistant", redirect_uris: [REDIRECT], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" },
  });
  const { client_id: clientId } = await registered.json();
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "data:read", state: "s", code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"), code_challenge_method: "S256", resource: `${E2E_URL}/mcp` });
  await page.goto(`/api/auth/oauth2/authorize?${query}`);
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Continue with email" }).click();
  await expect(page.getByRole("status")).toContainText(email);
  await page.goto(await latestSignInLink(email));
  await page.getByRole("button", { name: "Deny" }).click();
  await page.waitForURL(/^https:\/\/assistant\.example\/callback\?/);
  const back = new URL(page.url());
  expect(back.searchParams.get("code")).toBeNull();
  expect(back.searchParams.get("error")).toBe("access_denied");
});
