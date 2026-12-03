import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { resolveClientIp } from "../auth/client-ip.js";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { localDateInZone } from "../ingest/time.js";
import { HEALTH_DAYS_KIND, NUTRITION_SENT_KIND } from "../providers/apple-health/index.js";
import { type HealthEnvelope, firstIssue, healthBodySchema, healthSyncMessage, planHealthDays } from "../providers/apple-health/map.js";
import { MAX_BACKFILL_DAYS, ackBodySchema } from "../providers/apple-health/nutrition.js";
import {
  type Link, PROVIDER, confirmNutrition, fetchNutritionOffers, findConnection, findLink, findLinkByToken, issueToken, keepPayload, saveNutritionSettings, sentThrough, touchLink,
} from "../providers/apple-health/store.js";
import type { Providers } from "../providers/service.js";
import { readConsents } from "./consents.js";
import { type AppEnv, parseBody } from "./context.js";
import { readProfile } from "./profile.js";
import { addressKey, createRateLimit } from "./rate-limit.js";

/** Where the Shortcut calls. The token grants these three addresses and nothing else. */
export const SHORTCUT_API = "/api/apple-health";

const nutritionSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  includeWater: z.boolean(),
  /** Days before today to send as well when switching on. */
  backfillDays: z.number().int().min(0).max(MAX_BACKFILL_DAYS).default(0),
});

/**
 * Managing the Apple Health connection from the web app: creating, replacing and
 * revoking the sync token and switching the nutrition totals on. Signed-in users only.
 * Revoking is the ordinary disconnect (DELETE /api/connections/apple_health).
 */
export function appleHealthConnectionRoutes(deps: { db: Db; config: Config; providers: Providers }) {
  const { db, config, providers } = deps;

  async function status(userId: string) {
    const link = await findLink(db, userId);
    const consents = await readConsents(db, userId);
    return {
      urls: { sync: `${config.publicUrl}${SHORTCUT_API}/sync`, nutrition: `${config.publicUrl}${SHORTCUT_API}/nutrition`, nutritionAck: `${config.publicUrl}${SHORTCUT_API}/nutrition/ack` },
      // The token is never part of this: it is shown once, when it is created.
      token: link ? { createdAt: link.tokenCreatedAt.toISOString(), lastUsedAt: link.lastUsedAt?.toISOString() ?? null, expiresAt: link.expiresAt.toISOString(), expired: link.expiresAt <= new Date() } : null,
      nutrition: {
        enabled: link?.sendNutrition ?? false,
        includeWater: link?.includeWater ?? false,
        from: link?.nutritionFrom ?? null,
        sentThrough: link ? await sentThrough(db, userId) : null,
        /** False when storing nutrition data is switched off, in which case nothing is sent either. */
        allowed: consents.some((consent) => consent.category === "nutrition" && consent.granted),
      },
    };
  }

  return new Hono<AppEnv>()
    .get("/", async (c) => c.json(await status(c.get("user").id)))
    // Creates the connection if there is none, and a new token. An earlier token stops working.
    .post("/token", async (c) => {
      const userId = c.get("user").id;
      await providers.connectPersonal(userId, PROVIDER, {});
      const connection = await findConnection(db, userId);
      if (!connection) throw new Error("the Apple Health connection was not created");
      const token = await issueToken(db, connection);
      c.header("cache-control", "no-store");
      return c.json({ ...(await status(userId)), newToken: token });
    })
    .put("/nutrition", async (c) => {
      const body = await parseBody(c, nutritionSettingsSchema);
      if (!body.ok) return body.response;
      const userId = c.get("user").id;
      const link = await findLink(db, userId);
      if (!link) return c.json({ error: "not_connected" }, 404);
      await saveNutritionSettings(db, link, body.data, localDateInZone(new Date(), (await readProfile(db, userId)).timeZone));
      return c.json(await status(userId));
    });
}

type ErrorCode = "invalid_token" | "rate_limited" | "bad_request" | "too_large" | "not_enabled" | "busy" | "not_found" | "server_error";
type ShortcutEnv = { Variables: { link: Link } };

/** Requests a minute from one address, whatever token they carry. */
const IP_LIMIT = 120;
/** Requests with a token that does not work, per address in ten minutes, before the address has to wait. */
const BAD_TOKEN_LIMIT = 10;
/** Requests a minute with one token. A sync is one request; writing a week of nutrition totals is nine. */
const TOKEN_LIMIT = 40;
const MAX_BODY_BYTES = 16 * 1024;

const NO_TOKEN_TEXT = "This sync token does not work. Create a new one in Dynadash under Settings → Data sources and put it into the shortcut.";

/**
 * The addresses the iPhone Shortcut calls. No session cookie: each request carries the
 * user's sync token as a bearer token. A Shortcut cannot read an HTTP status, so every
 * answer is JSON with `ok`, and a failure has a `message` written to be shown as it is.
 * Nothing here logs or stores a token.
 */
export function appleHealthShortcutRoutes(deps: { db: Db; config: Config; providers: Providers; now?: () => Date }) {
  const { db, config, providers } = deps;
  const now = deps.now ?? (() => new Date());
  const clock = () => now().getTime();
  const perAddress = createRateLimit({ limit: IP_LIMIT, windowMs: 60_000, now: clock });
  const badTokens = createRateLimit({ limit: BAD_TOKEN_LIMIT, windowMs: 600_000, now: clock });
  const perToken = createRateLimit({ limit: TOKEN_LIMIT, windowMs: 60_000, now: clock });

  const headers = { "cache-control": "no-store" };
  const fail = (c: Context, status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500, error: ErrorCode, message: string, extra: Record<string, string> = {}) => c.json({ ok: false, error, message }, status, { ...headers, ...extra });
  const slowDown = (c: Context, seconds: number) => fail(c, 429, "rate_limited", `Too many requests. Try again in ${seconds} seconds.`, { "retry-after": String(seconds) });

  const addressOf = (c: Context): string => {
    let socketAddress: string | undefined;
    try {
      socketAddress = getConnInfo(c).remote.address;
    } catch {
      // No socket when the app is called in-process (tests).
    }
    // One key per IPv4 address and per IPv6 /64, so a client cannot spread itself over the addresses of its own network.
    return addressKey(resolveClientIp({ trustProxy: config.trustProxy, forwardedFor: c.req.header("x-forwarded-for"), clientIpHeader: config.clientIpHeader ? c.req.header(config.clientIpHeader) : undefined, socketAddress }) ?? "unknown");
  };

  const app = new Hono<ShortcutEnv>();

  app.onError((error, c) => {
    console.error("[apple-health] request failed", error instanceof Error ? error.message : error);
    return fail(c, 500, "server_error", "Dynadash could not handle this. Nothing was changed. Try again later.");
  });

  app.use("*", async (c, next) => {
    const waitFor = perAddress.take(addressOf(c)) ?? badTokens.blocked(addressOf(c));
    if (waitFor !== null) return slowDown(c, waitFor);
    await next();
  });
  app.use("*", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => fail(c, 413, "too_large", "The request is too large. Send at most 8 days at a time.") }));

  const withToken = async (c: Context<ShortcutEnv>, next: () => Promise<void>) => {
    const header = c.req.header("authorization") ?? "";
    const link = header.startsWith("Bearer ") ? await findLinkByToken(db, header.slice(7).trim(), now()) : null;
    if (!link) {
      badTokens.take(addressOf(c));
      return fail(c, 401, "invalid_token", NO_TOKEN_TEXT, { "www-authenticate": 'Bearer realm="dynadash-apple-health", error="invalid_token"' });
    }
    const waitFor = perToken.take(link.connectionId);
    if (waitFor !== null) return slowDown(c, waitFor);
    await touchLink(db, link, now());
    c.set("link", link);
    await next();
  };

  /** The body as JSON, or a failure the Shortcut can show. An empty body counts as {}. */
  async function readBody<T extends z.ZodType>(c: Context, schema: T): Promise<{ ok: true; data: z.infer<T> } | { ok: false; response: Response }> {
    const text = await c.req.text();
    let json: unknown;
    try {
      json = text.trim() === "" ? {} : JSON.parse(text);
    } catch {
      return { ok: false, response: fail(c, 400, "bad_request", "The request is not valid JSON. Check the Text action before Get Contents of URL: every text value needs quotes.") };
    }
    const parsed = schema.safeParse(json);
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, response: fail(c, 400, "bad_request", firstIssue(parsed.error)) };
  }

  /** Hands a stored payload to the provider framework, which maps it and records the run. */
  const handle = async (link: Link, kind: string, hashed: unknown, item: unknown) => providers.runPush(await keepPayload(db, link, kind, hashed, [item]));

  // Apple Health → Dynadash: day totals and readings.
  app.post("/sync", withToken, async (c) => {
    const body = await readBody(c, healthBodySchema);
    if (!body.ok) return body.response;
    const link = c.get("link");
    const [profile, consents] = await Promise.all([readProfile(db, link.userId), readConsents(db, link.userId)]);
    const allowed = new Set(consents.filter((consent) => consent.granted).map((consent) => consent.category));
    const plan = planHealthDays(body.data, { now: now(), profileTimeZone: profile.timeZone, allows: (category) => allowed.has(category) });
    const envelope: HealthEnvelope = { receivedAt: now().toISOString(), timeZone: profile.timeZone, withheld: plan.skipped.filter((skip) => skip.reason === "not_allowed").length, body: plan.kept };
    await handle(link, HEALTH_DAYS_KIND, plan.kept, envelope);
    return c.json({ ok: true, stored: plan.values.length, through: plan.through, skipped: plan.skipped, message: healthSyncMessage(plan) }, 200, headers);
  });

  const nutritionOff = (c: Context) => fail(c, 403, "not_enabled", "Writing nutrition totals to Apple Health is switched off. Switch it on in Dynadash under Settings → Data sources.");
  const nutritionAllowed = async (userId: string) => (await readConsents(db, userId)).some((consent) => consent.category === "nutrition" && consent.granted);

  // Dynadash → Apple Health: the totals of finished days for the Shortcut to log. `?mode=auto` marks a run an automation started; any other run counts as started by hand.
  app.get("/nutrition", withToken, async (c) => {
    const link = c.get("link");
    if (!link.sendNutrition || !(await nutritionAllowed(link.userId))) return nutritionOff(c);
    const timeZone = (await readProfile(db, link.userId)).timeZone;
    const outcome = await fetchNutritionOffers(db, link.connectionId, { now: now(), timeZone, manual: c.req.query("mode") !== "auto" });
    if (outcome.status === "off") return nutritionOff(c);
    if (outcome.status === "busy") return fail(c, 409, "busy", "Another run is writing to Apple Health right now. Try again in two minutes.");
    return c.json(
      {
        ok: true,
        time_zone: timeZone,
        lease_until: outcome.leaseUntil.toISOString(),
        entries: outcome.entries,
        notices: outcome.notices,
        status: { sent_through: outcome.sentThrough, next_day_ready_at: outcome.nextDayReadyAt.toISOString() },
      },
      200,
      headers,
    );
  });

  // What the Shortcut logged, one entry at a time, then `done` with the lease to end the run.
  app.post("/nutrition/ack", withToken, async (c) => {
    const body = await readBody(c, ackBodySchema);
    if (!body.ok) return body.response;
    const link = c.get("link");
    const timeZone = (await readProfile(db, link.userId)).timeZone;
    const outcome = await confirmNutrition(db, link.connectionId, body.data, { now: now(), timeZone });
    if (outcome.status === "off") return nutritionOff(c);
    if (outcome.status === "invalid") return fail(c, 400, "bad_request", `entries[${outcome.index}].values holds something this connection does not send. Send the entry back as it was received.`);
    if (outcome.finished) await handle(link, NUTRITION_SENT_KIND, { ...outcome.finished, at: now().toISOString() }, { receivedAt: now().toISOString(), ...outcome.finished });
    return c.json({ ok: true, applied: outcome.applied, skipped: outcome.skipped }, 200, headers);
  });

  // A wrong address or method still answers in a form the Shortcut can show.
  app.all("*", (c) => fail(c, 404, "not_found", "Dynadash has no such address. Check the address in the shortcut."));

  return app;
}
