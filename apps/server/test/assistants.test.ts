import { createHash, randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REFRESH_RETRY_WINDOW_SECONDS } from "../src/auth/index.js";
import { oauthConsents, oauthRefreshTokens } from "../src/db/schema/index.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- API results are checked field by field */

/**
 * Stand-in for the web: the metadata documents assistants publish at their https
 * client_id (Claude Code and Codex identify themselves this way).
 */
const CLI_CLIENT_ID = "https://cli-assistant.example/oauth/client-metadata.json";
const documents: Record<string, unknown> = {
  [CLI_CLIENT_ID]: {
    client_id: CLI_CLIENT_ID,
    client_name: "Terminal Assistant",
    client_uri: "https://cli-assistant.example",
    // A command-line assistant listens on whatever local port is free, so it lists the address without one.
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  },
};
const fetched: string[] = [];
const clientMetadataHttp = (url: string) => {
  fetched.push(url);
  const document = documents[url];
  return document ? new Response(JSON.stringify(document), { headers: { "content-type": "application/json" } }) : new Response("not found", { status: 404 });
};

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp({}, { clientMetadataHttp });
});
afterAll(() => t.stop());

type Api = Awaited<ReturnType<typeof t.signIn>>;
const RESOURCE = "http://localhost:3000/mcp";
const STORAGE = ["activity", "body", "assistant_access"] as const;

/** Sends the signed-in user's browser to the authorization endpoint, as an assistant does. */
async function startAuthorization(api: Api, client: { clientId: string; redirectUri: string; scopes?: string[] }) {
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope: (client.scopes ?? ["data:read", "data:write", "offline_access"]).join(" "),
    state: "state",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const response = await api(`/api/auth/oauth2/authorize?${query}`, { redirect: "manual" });
  return { response, verifier };
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  scope: string;
  expires_in: number;
}

/** The whole sign-in for an assistant that is already known by its client id: consent, code, tokens. */
async function connect(api: Api, client: { clientId: string; redirectUri: string; scopes?: string[] }): Promise<Tokens> {
  const { response, verifier } = await startAuthorization(api, client);
  const location = new URL(response.headers.get("location") ?? "", t.config.publicUrl);
  let callback: URL;
  if (location.pathname === "/oauth/consent") {
    const consent = await api("/api/auth/oauth2/consent", { method: "POST", body: JSON.stringify({ accept: true, oauth_query: location.search.slice(1) }) });
    if (!consent.ok) throw new Error(`consent failed: ${consent.status} ${await consent.text()}`);
    callback = new URL(((await consent.json()) as { url: string }).url);
  } else {
    // Already consented to these scopes: straight back to the assistant.
    callback = location;
  }
  expect(`${callback.origin}${callback.pathname}`).toBe(client.redirectUri);
  const exchanged = await t.app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: callback.searchParams.get("code")!, redirect_uri: client.redirectUri, client_id: client.clientId, code_verifier: verifier, resource: RESOURCE }),
  });
  if (!exchanged.ok) throw new Error(`token exchange failed: ${exchanged.status} ${await exchanged.text()}`);
  return (await exchanged.json()) as Tokens;
}

const refresh = (clientId: string, refreshToken: string) =>
  t.app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: RESOURCE }),
  });

/** A bare MCP request with the given access token, to see whether the door opens at all. */
const knock = (accessToken: string) =>
  t.app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });

async function callTool(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const client = new Client({ name: "test-assistant", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(RESOURCE), {
      fetch: (input, init) => Promise.resolve(t.app.request(input as string | URL | Request, init)),
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    }),
  );
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error((result.content as Array<{ text?: string }>)[0]?.text ?? "tool error");
  return result.structuredContent;
}

const listOf = async (api: Api) => ((await (await api("/api/assistants")).json()) as any).assistants as any[];
const disconnect = (api: Api, clientId: string) => api(`/api/assistants/${encodeURIComponent(clientId)}`, { method: "DELETE" });

describe("the list of connected assistants", () => {
  it("needs a signed-in user", async () => {
    expect((await t.app.request("/api/assistants")).status).toBe(401);
    expect((await t.app.request("/api/assistants/anything", { method: "DELETE" })).status).toBe(401);
  });

  it("shows each assistant with what it may do, only to the user who connected it", async () => {
    const { api } = await t.createUser("list@example.com", [...STORAGE]);
    const other = await t.createUser("list-other@example.com", [...STORAGE]);
    expect(await listOf(api)).toEqual([]);

    const before = Date.now();
    const full = await t.connectAssistant(api, ["data:read", "data:write", "clinical:read", "offline_access"]);
    const readOnly = await t.connectAssistant(api, ["data:read"]);
    const assistants = await listOf(api);
    expect(assistants).toHaveLength(2);
    const [first, second] = assistants;
    expect(first).toMatchObject({ clientId: full.clientId, name: "Test Assistant", host: "assistant.example", access: { read: true, write: true, clinical: true, staysConnected: true } });
    expect(second).toMatchObject({ clientId: readOnly.clientId, access: { read: true, write: false, clinical: false, staysConnected: false } });
    expect(Date.parse(first.connectedAt)).toBeGreaterThan(before - 2000);
    expect(Date.parse(first.lastActiveAt)).toBeGreaterThanOrEqual(Date.parse(first.connectedAt));
    // Nothing secret is listed.
    expect(JSON.stringify(assistants)).not.toContain(full.tokens.access_token);
    expect(JSON.stringify(assistants)).not.toContain(full.tokens.refresh_token!);

    expect(await listOf(other.api)).toEqual([]);
    expect((await disconnect(other.api, full.clientId)).status).toBe(404);
    expect(await listOf(api)).toHaveLength(2);
  });
});

describe("where a listed assistant is said to live", () => {
  it("comes from the address it returns to, never from the home page it names for itself", async () => {
    const { api } = await t.createUser("spoof@example.com", [...STORAGE]);
    const registered = await t.app.request("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", client_uri: "https://claude.ai", redirect_uris: ["https://evil.example/cb"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    });
    expect(registered.status).toBe(201);
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    await connect(api, { clientId, redirectUri: "https://evil.example/cb" });
    const [listed] = await listOf(api);
    expect(listed).toMatchObject({ clientId, name: "Claude", host: "evil.example" });
    expect(JSON.stringify(listed)).not.toContain("claude.ai");
  });

  it("is the host of the identifier for an assistant known by its web address", async () => {
    const { api } = await t.createUser("cimd-host@example.com", [...STORAGE]);
    await connect(api, { clientId: CLI_CLIENT_ID, redirectUri: "http://127.0.0.1:41002/callback" });
    expect(await listOf(api)).toMatchObject([{ clientId: CLI_CLIENT_ID, host: "cli-assistant.example" }]);
  });
});

describe("disconnecting one assistant", () => {
  it("ends that assistant's access at once and leaves the others alone", async () => {
    const { api } = await t.createUser("revoke@example.com", [...STORAGE]);
    const gone = await t.connectAssistant(api);
    const kept = await t.connectAssistant(api);
    expect((await gone.call<any>("get_overview")).today).toBeTruthy();
    expect((await knock(gone.tokens.access_token)).status).toBe(200);

    const response = await disconnect(api, gone.clientId);
    expect(response.status).toBe(200);
    expect((await listOf(api)).map((assistant) => assistant.clientId)).toEqual([kept.clientId]);

    // The access token is still inside its hour and correctly signed, but the grant is gone.
    const refused = await knock(gone.tokens.access_token);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(refused.headers.get("www-authenticate")).toContain('resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"');
    await expect(gone.call("get_overview")).rejects.toThrow();

    // Nor can it get a new one.
    const refreshed = await refresh(gone.clientId, gone.tokens.refresh_token!);
    expect(refreshed.status).toBe(400);
    expect(((await refreshed.json()) as any).error).toBe("invalid_grant");

    expect((await kept.call<any>("get_overview")).today).toBeTruthy();
    expect((await refresh(kept.clientId, kept.tokens.refresh_token!)).status).toBe(200);
    expect((await disconnect(api, gone.clientId)).status).toBe(404);
  });

  it("keeps a token from before the disconnect dead after the same assistant is connected again", async () => {
    const { api } = await t.createUser("reconnect@example.com", [...STORAGE]);
    const first = await connect(api, { clientId: CLI_CLIENT_ID, redirectUri: "http://127.0.0.1:41001/callback" });
    expect((await knock(first.access_token)).status).toBe(200);
    expect((await disconnect(api, CLI_CLIENT_ID)).status).toBe(200);
    expect((await knock(first.access_token)).status).toBe(401);

    // Token times are whole seconds; make sure the new grant is visibly newer than the old token.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = await connect(api, { clientId: CLI_CLIENT_ID, redirectUri: "http://127.0.0.1:41001/callback" });
    expect((await knock(second.access_token)).status).toBe(200);
    expect((await knock(first.access_token)).status).toBe(401);
    expect((await refresh(CLI_CLIENT_ID, first.refresh_token)).status).toBe(400);
  });

  it("makes a sign-in code the assistant had not used yet worthless", async () => {
    const { api, userId } = await t.createUser("late-code@example.com", [...STORAGE]);
    const other = await t.createUser("late-code-other@example.com", [...STORAGE]);
    const client = { clientId: CLI_CLIENT_ID, redirectUri: "http://127.0.0.1:41003/callback" };
    const pendingCode = async (user: Api) => {
      const { response, verifier } = await startAuthorization(user, client);
      const location = new URL(response.headers.get("location") ?? "", t.config.publicUrl);
      const consent = await user("/api/auth/oauth2/consent", { method: "POST", body: JSON.stringify({ accept: true, oauth_query: location.search.slice(1) }) });
      return { code: new URL(((await consent.json()) as { url: string }).url).searchParams.get("code")!, verifier };
    };
    const redeem = ({ code, verifier }: { code: string; verifier: string }) =>
      t.app.request("/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: client.redirectUri, client_id: client.clientId, code_verifier: verifier, resource: RESOURCE }),
      });
    // The user agrees, then disconnects before the assistant has exchanged its code.
    const mine = await pendingCode(api);
    const theirs = await pendingCode(other.api);
    expect((await disconnect(api, CLI_CLIENT_ID)).status).toBe(200);
    const late = await redeem(mine);
    expect(late.status).toBe(400);
    expect(((await late.json()) as any).refresh_token).toBeUndefined();
    // Connecting again later starts from nothing: no token from before exists to come back to life.
    expect(await t.db.select().from(oauthRefreshTokens).where(eq(oauthRefreshTokens.userId, userId))).toEqual([]);
    // Another user's code for the same assistant is untouched.
    expect((await redeem(theirs)).status).toBe(200);
  });

  it("refuses a token that claims more than the user's consent allows", async () => {
    const { api, userId } = await t.createUser("narrowed@example.com", [...STORAGE]);
    const tokens = await connect(api, { clientId: CLI_CLIENT_ID, redirectUri: "http://127.0.0.1:41004/callback" });
    expect((await knock(tokens.access_token)).status).toBe(200);
    await t.db.update(oauthConsents).set({ scopes: ["data:read", "offline_access"] }).where(eq(oauthConsents.userId, userId));
    expect((await knock(tokens.access_token)).status).toBe(401);
  });

  it("does not touch another user's connection to the same assistant", async () => {
    const one = await t.createUser("shared-one@example.com", [...STORAGE]);
    const two = await t.createUser("shared-two@example.com", [...STORAGE]);
    const redirectUri = "http://localhost:41002/callback";
    const oneTokens = await connect(one.api, { clientId: CLI_CLIENT_ID, redirectUri });
    const twoTokens = await connect(two.api, { clientId: CLI_CLIENT_ID, redirectUri });
    expect((await disconnect(one.api, CLI_CLIENT_ID)).status).toBe(200);
    expect((await knock(oneTokens.access_token)).status).toBe(401);
    expect((await knock(twoTokens.access_token)).status).toBe(200);
    expect((await refresh(CLI_CLIENT_ID, twoTokens.refresh_token)).status).toBe(200);
    expect(await listOf(two.api)).toHaveLength(1);
  });
});

describe("an assistant that identifies itself with a web address (Client ID Metadata Document)", () => {
  it("connects with a local return address on any port and gets a working token", async () => {
    const { api } = await t.createUser("cimd@example.com", [...STORAGE]);
    const redirectUri = "http://127.0.0.1:53682/callback";

    // The consent screen can show who is asking, taken from the document.
    const { response } = await startAuthorization(api, { clientId: CLI_CLIENT_ID, redirectUri });
    expect(new URL(response.headers.get("location") ?? "", t.config.publicUrl).pathname).toBe("/oauth/consent");
    const shown = (await (await api(`/api/auth/oauth2/public-client?client_id=${encodeURIComponent(CLI_CLIENT_ID)}`)).json()) as any;
    expect(shown.client_name).toBe("Terminal Assistant");

    const tokens = await connect(api, { clientId: CLI_CLIENT_ID, redirectUri });
    expect(tokens.scope.split(" ").sort()).toEqual(["data:read", "data:write", "offline_access"]);
    // Only the assistant's own document was ever asked for.
    expect(new Set(fetched)).toEqual(new Set([CLI_CLIENT_ID]));

    const overview = await callTool(tokens.access_token, "get_overview");
    expect(overview.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const logged = await callTool(tokens.access_token, "log_measurement", { metric: "weight", value: 71.2 });
    expect(logged.changeId).toBeTruthy();

    const refreshed = await refresh(CLI_CLIENT_ID, tokens.refresh_token);
    expect(refreshed.status).toBe(200);
    expect((await knock(((await refreshed.json()) as Tokens).access_token)).status).toBe(200);

    const [listed] = await listOf(api);
    expect(listed).toMatchObject({ clientId: CLI_CLIENT_ID, name: "Terminal Assistant", host: "cli-assistant.example", access: { read: true, write: true, clinical: false } });
    // The address is the id, so disconnecting must cope with slashes and colons in it.
    expect((await disconnect(api, CLI_CLIENT_ID)).status).toBe(200);
    expect(await listOf(api)).toEqual([]);
  });

  it("refuses a return address that is not in the document", async () => {
    const { api } = await t.createUser("cimd-bad@example.com", [...STORAGE]);
    for (const redirectUri of ["https://evil.example/callback", "http://127.0.0.1:53682/elsewhere", "http://192.168.1.10:53682/callback"]) {
      const { response } = await startAuthorization(api, { clientId: CLI_CLIENT_ID, redirectUri });
      // No consent screen and no code: the browser lands on Supabody's own error page, never on the unlisted address.
      const location = new URL(response.headers.get("location") ?? "", t.config.publicUrl);
      expect(`${location.origin}${location.pathname}`, redirectUri).toBe("http://localhost:3000/api/auth/error");
      expect(location.searchParams.get("error"), redirectUri).toMatch(/^invalid_(redirect|request)$/);
      expect(location.searchParams.has("code"), redirectUri).toBe(false);
    }
    expect(await listOf(api)).toEqual([]);
  });

  it("refuses an assistant whose document cannot be fetched or names a different id", async () => {
    const { api } = await t.createUser("cimd-missing@example.com", [...STORAGE]);
    const missing = await startAuthorization(api, { clientId: "https://nobody.example/client.json", redirectUri: "http://127.0.0.1:5000/callback" });
    expect(missing.response.headers.get("location") ?? "").not.toContain("/oauth/consent");

    const impostor = "https://impostor.example/client.json";
    documents[impostor] = { ...(documents[CLI_CLIENT_ID] as object), client_id: CLI_CLIENT_ID };
    const mismatch = await startAuthorization(api, { clientId: impostor, redirectUri: "http://127.0.0.1:5000/callback" });
    expect(mismatch.response.headers.get("location") ?? "").not.toContain("/oauth/consent");
  });
});

describe("refreshing", () => {
  it("gives a repeated refresh request the same answer instead of signing the assistant out", async () => {
    expect(REFRESH_RETRY_WINDOW_SECONDS).toBeGreaterThanOrEqual(30);
    const { api } = await t.createUser("refresh@example.com", [...STORAGE]);
    const { clientId, tokens } = await t.connectAssistant(api);
    const original = tokens.refresh_token!;

    const first = await refresh(clientId, original);
    expect(first.status).toBe(200);
    const firstTokens = (await first.json()) as Tokens;
    // Every refresh hands out a new refresh token.
    expect(firstTokens.refresh_token).toBeTruthy();
    expect(firstTokens.refresh_token).not.toBe(original);

    // The answer got lost on the way, so the assistant asks again with the token it still has.
    const retry = await refresh(clientId, original);
    expect(retry.status).toBe(200);
    const retryTokens = (await retry.json()) as Tokens;
    expect(retryTokens.refresh_token).toBe(firstTokens.refresh_token);
    expect(retryTokens.access_token).toBe(firstTokens.access_token);
    expect((await knock(retryTokens.access_token)).status).toBe(200);

    // The connection carries on from the new token.
    const next = await refresh(clientId, firstTokens.refresh_token);
    expect(next.status).toBe(200);
    const nextTokens = (await next.json()) as Tokens;
    expect((await knock(nextTokens.access_token)).status).toBe(200);

    // Once the retry window has passed, the replaced token is worth nothing.
    await t.db.update(oauthRefreshTokens).set({ rotationReplayExpiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRefreshTokens.clientId, clientId));
    const late = await refresh(clientId, original);
    expect(late.status).toBe(400);
    expect(((await late.json()) as any).error).toBe("invalid_grant");
  });
});
