import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { exerciseMediaDir } from "./exercises/library.js";
import { sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { accountRoutes } from "./api/account.js";
import { assistantRoutes } from "./api/assistants.js";
import { consentRoutes } from "./api/consents.js";
import { type AppEnv, requireUser } from "./api/context.js";
import { profileRoutes } from "./api/profile.js";
import { resolveClientIp, withClientIp } from "./auth/client-ip.js";
import { type Auth, signInMethods } from "./auth/index.js";
import type { Config } from "./config.js";
import { reportError } from "./errors.js";
import type { Db } from "./db/client.js";
import type { Jobs } from "./jobs/index.js";
import { dataRoutes } from "./api/data.js";
import { trainingRoutes } from "./api/training.js";
import { importRoutes } from "./api/imports.js";
import { createMcpEndpoint } from "./mcp/server.js";
import { connectionRoutes } from "./api/connections.js";
import { SHORTCUT_API, appleHealthConnectionRoutes, appleHealthShortcutRoutes } from "./api/apple-health.js";
import { webhookRoutes } from "./api/webhooks.js";
import { pluginRoutes } from "./api/plugins.js";
import type { Providers } from "./providers/service.js";
import { nutritionRoutes } from "./api/nutrition.js";
import { nutritionInsightRoutes } from "./api/nutrition-insights.js";
import { createFoodLookup } from "./nutrition/foods.js";
import { planRoutes } from "./api/planning.js";
import { strengthRoutes } from "./api/strength.js";
import { bodyRoutes } from "./api/body.js";
import { bodyHistoryRoutes } from "./api/body-history.js";
import { nutritionHistoryRoutes } from "./api/nutrition-history.js";
import type { Planning } from "./planning/push.js";
import { exportCsvRoutes } from "./api/export-csv.js";
import { bodyLimit } from "hono/body-limit";

/** Upper bound on one request to the MCP endpoint. */
export const MCP_MAX_BODY_BYTES = 2 * 1024 * 1024;

export function createApp(deps: { db: Db; auth: Auth; config: Config; jobs: Jobs; providers: Providers; planning?: Planning; version?: string; foodHttp?: typeof fetch }) {
  const { db, auth, config, jobs, providers } = deps;
  const app = new Hono<AppEnv>();

  app.onError((error, c) => {
    console.error(error);
    reportError(error, { route: `${c.req.method} ${c.req.routePath}` });
    return c.json({ error: "internal_error" }, 500);
  });

  app.get("/healthz", async (c) => {
    await db.execute(sql`select 1`);
    return c.json({ status: "ok", ...(config.source.commit ? { commit: config.source.commit } : {}) });
  });

  /** The request with the visitor's address attached, which the sign-in rate limits are counted by. */
  const withVisitorAddress = (c: Context, request: Request = c.req.raw): Request => {
    let socketAddress: string | undefined;
    try {
      socketAddress = getConnInfo(c).remote.address;
    } catch {
      // No socket when the app is called in-process (tests).
    }
    return withClientIp(request, resolveClientIp({ trustProxy: config.trustProxy, forwardedFor: c.req.header("x-forwarded-for"), clientIpHeader: config.clientIpHeader ? c.req.header(config.clientIpHeader) : undefined, socketAddress }));
  };

  // AI assistants reach these from their own origins (browser-based clients included),
  // so they answer any origin. They carry no cookies: access is by bearer token only.
  const openCors = cors({ origin: "*", allowHeaders: ["Authorization", "Content-Type", "Accept", "MCP-Protocol-Version", "Mcp-Session-Id", "Mcp-Method", "Mcp-Name", "Last-Event-ID"], exposeHeaders: ["WWW-Authenticate", "Mcp-Session-Id"] });
  for (const path of ["/.well-known/*", "/mcp", "/api/auth/oauth2/token", "/api/auth/oauth2/register", "/api/auth/oauth2/revoke", "/api/auth/jwks"]) app.use(path, openCors);

  // Proof that this server's operator owns the domain, for a listing in an assistant's directory.
  const proofs = { "/.well-known/openai-apps-challenge": config.domainProofs.openai, "/.well-known/google-connected-apps": config.domainProofs.google };
  for (const [proofPath, proof] of Object.entries(proofs)) {
    if (proof) app.get(proofPath, (c) => (proof.trimStart().startsWith("{") ? c.body(proof, 200, { "content-type": "application/json" }) : c.text(proof)));
  }

  // Some assistants look for the sign-in server's description at the root rather than under its own path.
  app.on(["GET", "HEAD"], "/.well-known/oauth-authorization-server", (c) => {
    const url = new URL(c.req.url);
    url.pathname = "/.well-known/oauth-authorization-server/api/auth";
    return auth.handler(withVisitorAddress(c, new Request(url, c.req.raw)));
  });

  // OAuth discovery documents: where to sign in and which scopes exist.
  app.on(["GET", "HEAD"], "/.well-known/*", (c) => auth.handler(withVisitorAddress(c)));

  const mcpEndpoint = createMcpEndpoint({
    db,
    auth,
    config,
    version: deps.version ?? "0.0.0",
    foods: createFoodLookup({ db, http: deps.foodHttp, usdaApiKey: config.usdaApiKey }),
    planning: deps.planning,
  });
  // The largest legitimate call is a diary import (200,000 characters of CSV); nothing needs more.
  app.use("/mcp", bodyLimit({ maxSize: MCP_MAX_BODY_BYTES, onError: (c) => c.json({ error: "too_large", message: "The request is too large." }, 413) }));
  app.all("/mcp", (c) => mcpEndpoint(c.req.raw));

  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(withVisitorAddress(c)));
  app.get("/api/config", (c) => c.json({ signInMethods: signInMethods(config), source: config.source, legal: config.legal }));

  const authed = requireUser(auth);
  for (const prefix of ["/api/account", "/api/profile", "/api/consents", "/api/imports", "/api/data", "/api/connections", "/api/plan", "/api/strength"]) {
    app.use(prefix, authed);
    app.use(`${prefix}/*`, authed);
  }
  app.use("/api/assistants", authed).use("/api/assistants/*", authed).route("/api/assistants", assistantRoutes(db));
  app.route("/api/account/export-csv", exportCsvRoutes(db));
  app.route("/api/account", accountRoutes(db, providers));
  app.route("/api/profile", profileRoutes(db));
  app.route("/api/consents", consentRoutes(db));
  app.route("/api/imports", importRoutes(db, jobs));
  app.route("/api/data/nutrition/insights", nutritionInsightRoutes(db));
  app.route("/api/data/nutrition/history", nutritionHistoryRoutes(db));
  app.route("/api/data/nutrition", nutritionRoutes(db));
  app.route("/api/data/body/history", bodyHistoryRoutes(db));
  app.route("/api/data/body", bodyRoutes(db));
  app.route("/api/data", dataRoutes(db));
  app.route("/api/data/training", trainingRoutes(db));
  app.route("/api/connections/apple_health", appleHealthConnectionRoutes({ db, config, providers }));
  app.route(SHORTCUT_API, appleHealthShortcutRoutes({ db, config, providers }));
  app.route("/api/connections", connectionRoutes(providers));
  app.route("/api/plan", planRoutes(db));
  app.route("/api/strength", strengthRoutes(db, deps.planning));
  app.route("/api/webhooks", webhookRoutes(providers, config));
  app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
  app.use("/plugins/*", cors({ origin: "*" }));
  app.route("/plugins", pluginRoutes(config));

  // Pictures of the exercise library (data/exercises/wger/media): fixed files, cached for a week.
  app.use("/exercise-media/*", async (c, next) => {
    await next();
    if (c.res.ok) c.header("cache-control", "public, max-age=604800");
  });
  app.use("/exercise-media/*", serveStatic({ root: exerciseMediaDir(), rewriteRequestPath: (p) => p.replace(/^\/exercise-media/, "") }));
  app.get("/exercise-media/*", (c) => c.json({ error: "not_found" }, 404));

  // In production the built web app is served by this process; unknown paths fall
  // back to index.html so client-side routes work on reload.
  if (config.webDist && existsSync(path.join(config.webDist, "index.html"))) {
    const indexHtml = readFileSync(path.join(config.webDist, "index.html"), "utf8");
    app.use("*", serveStatic({ root: config.webDist }));
    app.get("*", (c) => c.html(indexHtml));
  }

  return app;
}
