import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { type APIRequestContext, expect, test } from "@playwright/test";
import { E2E_URL } from "../playwright.config.js";
import { signIn } from "./helpers.js";

/**
 * The running server offers the built widget bundles to a connected assistant: every
 * bundle in packages/widgets/dist is listed as a ui://dynadash/ resource and read back
 * as the very document the build wrote. (How the widgets look and behave is in widgets.spec.ts.)
 */

const REDIRECT = "https://assistant.example/callback";
const DIST = path.resolve("../packages/widgets/dist");

/** One MCP request over HTTP, the way an assistant's server sends it. The answer comes as JSON or as an event stream. */
async function mcp(api: APIRequestContext, token: string, method: string, params: Record<string, unknown> = {}) {
  const response = await api.post(`${E2E_URL}/mcp`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    data: { jsonrpc: "2.0", id: 1, method, params },
  });
  const text = await response.text();
  expect(response.ok(), `${method}: ${response.status()} ${text}`).toBe(true);
  const body = (response.headers()["content-type"] ?? "").includes("text/event-stream")
    ? text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean).at(-1)!
    : text;
  const message = JSON.parse(body) as { result?: Record<string, unknown>; error?: { message: string } };
  expect(message.error, `${method}: ${message.error?.message}`).toBeUndefined();
  return message.result!;
}

test("a connected assistant is offered the built widgets", async ({ page, playwright }, testInfo) => {
  const bundles = readdirSync(DIST).filter((file) => file.endsWith(".html")).sort();
  expect(bundles.length).toBeGreaterThan(0);

  await signIn(page, `widget-resources-${testInfo.project.name}@example.com`);
  await page.route("https://assistant.example/**", (route) => route.fulfill({ contentType: "text/html", body: "<h1>Back at the assistant</h1>" }));
  // The assistant's own server: it has none of the user's cookies.
  const assistant = await playwright.request.newContext();
  const registered = await assistant.post(`${E2E_URL}/api/auth/oauth2/register`, {
    data: { client_name: "Widget Assistant", redirect_uris: [REDIRECT], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" },
  });
  expect(registered.ok(), await registered.text()).toBe(true);
  const { client_id: clientId } = await registered.json();
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "data:read", state: "s",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${E2E_URL}/mcp`,
  });
  await page.goto(`/api/auth/oauth2/authorize?${query}`);
  await page.getByRole("button", { name: "Allow" }).click();
  await page.waitForURL(/^https:\/\/assistant\.example\/callback\?/);
  const code = new URL(page.url()).searchParams.get("code")!;

  const exchanged = await assistant.post(`${E2E_URL}/api/auth/oauth2/token`, {
    form: { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${E2E_URL}/mcp` },
  });
  expect(exchanged.ok(), await exchanged.text()).toBe(true);
  const { access_token: token } = await exchanged.json();

  await mcp(assistant, token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0.0.0" } });
  const listed = (await mcp(assistant, token, "resources/list")).resources as Array<{ uri: string; mimeType?: string }>;
  const widgets = listed.filter((resource) => resource.uri.startsWith("ui://dynadash/"));
  expect(widgets.map((resource) => resource.uri).sort()).toEqual(bundles.map((file) => `ui://dynadash/${file}`));

  for (const file of bundles) {
    const read = await mcp(assistant, token, "resources/read", { uri: `ui://dynadash/${file}` });
    const [content] = read.contents as Array<{ uri: string; mimeType: string; text: string }>;
    expect(content!.mimeType).toBe(widgets.find((resource) => resource.uri === content!.uri)!.mimeType);
    // The real bundle: a whole document with its script written in, exactly as built.
    expect(content!.text).toBe(readFileSync(path.join(DIST, file), "utf8"));
    expect(content!.text).toMatch(/^<!doctype html>/);
    expect(content!.text.length).toBeGreaterThan(50_000);
    expect(content!.text).toContain("<script");
  }
  await assistant.dispose();
});
