import type { ConsentCategory } from "@dynadash/shared";
import { createHash, randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import pg from "pg";
import { createApp } from "../src/app.js";
import { createAuth } from "../src/auth/index.js";
import { type Config, loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { createInlineJobs, createJobHandlers } from "../src/jobs/index.js";
import type { Mail } from "../src/mail.js";
import { createPlanning } from "../src/planning/push.js";
import { createProviders } from "../src/providers/service.js";

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://dynadash:dynadash@localhost:5437/postgres";
// A different name per checkout lets several checkouts run their tests at the same time.
const TEST_DB = process.env.TEST_DATABASE_NAME ?? "dynadash_test";

/** A fresh, migrated database and an app wired to it, with outgoing mail captured. */
export async function startTestApp(
  overrides: Partial<NodeJS.ProcessEnv> = {},
  options: { providerHttp?: typeof fetch; clientMetadataHttp?: (url: string) => Response | Promise<Response>; foodHttp?: typeof fetch } = {},
) {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.query(`create database ${TEST_DB}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  const config: Config = loadConfig({
    DATABASE_URL: url.toString(),
    PUBLIC_URL: "http://localhost:3000",
    AUTH_SECRET: "test-secret-test-secret-test-secret-test",
    ...overrides,
  });
  await runMigrations(config.databaseUrl);

  const { db, pool } = createDb(config.databaseUrl);
  const outbox: Mail[] = [];
  // An assistant's metadata document (its https client_id) comes from the given stand-in, never from the network.
  const fetchClientMetadata = (input: string | URL | Request) => (options.clientMetadataHttp ?? (() => new Response("no metadata stand-in in this test", { status: 404 })))(input instanceof Request ? input.url : String(input));
  const auth = createAuth({ db, config, mailer: { send: async (mail) => void outbox.push(mail) }, fetchClientMetadata });
  // Tests never reach real providers: calls go to the given stand-in, or fail.
  const refuse: typeof fetch = (input) => Promise.reject(new Error(`unexpected provider request: ${String(input)}`));
  const providers = createProviders({ db, config, jobs: () => jobs, http: options.providerHttp ?? refuse });
  const handlers = createJobHandlers(
    { db },
    {
      "provider-sync": ({ connectionId, trigger }) => providers.runSync(connectionId, trigger),
      "provider-webhook": ({ rawPayloadId }) => providers.runPush(rawPayloadId),
      "provider-backfill": ({ connectionId, start }) => providers.runBackfill(connectionId, start),
      "push-planned-workouts": ({ userId }) => planning.syncPushes(userId).then(() => undefined),
    },
  );
  const planning = createPlanning({ db, providers, jobs: () => jobs });
  const jobs = createInlineJobs(() => handlers);
  const app = createApp({ db, auth, config, jobs, providers, planning, foodHttp: options.foodHttp ?? refuse });

  /** Signs in through the real magic-link flow and returns a fetch bound to the session cookie. */
  async function signIn(email: string) {
    const requested = await app.request("/api/auth/sign-in/magic-link", {
      method: "POST",
      headers: { "content-type": "application/json", origin: config.publicUrl },
      body: JSON.stringify({ email }),
    });
    if (!requested.ok) throw new Error(`magic link request failed: ${requested.status} ${await requested.text()}`);
    const link = outbox.at(-1)?.text.match(/https?:\/\/\S+/)?.[0];
    if (!link) throw new Error("no sign-in link was mailed");
    const linkUrl = new URL(link);
    const verified = await app.request(linkUrl.pathname + linkUrl.search);
    const cookie = verified.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    if (!cookie) throw new Error(`sign-in did not set a cookie (status ${verified.status})`);
    return (path: string, init: RequestInit = {}) =>
      app.request(path, {
        ...init,
        headers: { cookie, origin: config.publicUrl, "content-type": "application/json", ...init.headers },
      });
  }

  /** Signs a user in and grants the given consent categories. */
  async function createUser(email: string, consents: ConsentCategory[] = []) {
    const api = await signIn(email);
    for (const category of consents) {
      await api("/api/consents", { method: "POST", body: JSON.stringify({ category, granted: true }) });
    }
    const account = (await (await api("/api/account")).json()) as { id: string };
    return { api, userId: account.id };
  }

  type Api = Awaited<ReturnType<typeof signIn>>;
  const REDIRECT = "https://assistant.example/callback";
  const resource = `${config.publicUrl}/mcp`;

  /**
   * Does what Claude or ChatGPT does when a user adds Dynadash: registers itself,
   * sends the signed-in user through the consent screen and exchanges the code
   * for tokens. Returns the tokens and a connected MCP client.
   */
  async function connectAssistant(api: Api, scopes: string[] = ["data:read", "data:write", "offline_access"]) {
    const registered = await app.request("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Test Assistant", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    });
    if (!registered.ok) throw new Error(`client registration failed: ${registered.status} ${await registered.text()}`);
    const { client_id: clientId } = (await registered.json()) as { client_id: string };

    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: scopes.join(" "),
      state: "state",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource,
    });
    const authorize = await api(`/api/auth/oauth2/authorize?${query}`, { redirect: "manual" });
    const consentUrl = new URL(authorize.headers.get("location") ?? "", config.publicUrl);
    if (consentUrl.pathname !== "/oauth/consent") throw new Error(`expected the consent page, got ${authorize.status} ${authorize.headers.get("location")}`);
    const consent = await api("/api/auth/oauth2/consent", { method: "POST", body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }) });
    if (!consent.ok) throw new Error(`consent failed: ${consent.status} ${await consent.text()}`);
    const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code")!;
    const exchanged = await app.request("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource }),
    });
    if (!exchanged.ok) throw new Error(`token exchange failed: ${exchanged.status} ${await exchanged.text()}`);
    const tokens = (await exchanged.json()) as { access_token: string; refresh_token?: string; scope: string; expires_in: number };

    const client = new Client({ name: "test-assistant", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(resource), {
        fetch: (input, init) => Promise.resolve(app.request(input as string | URL | Request, init)),
        requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
      }),
    );
    /** Calls a tool and returns its structured result, or throws the tool's error text. */
    async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error((result.content as Array<{ text?: string }>)[0]?.text ?? "tool error");
      return result.structuredContent as T;
    }
    return { client, clientId, tokens, call };
  }

  return { app, db, config, outbox, jobs, providers, planning, signIn, createUser, connectAssistant, stop: () => pool.end() };
}
