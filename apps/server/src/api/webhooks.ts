import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Config } from "../config.js";
import type { Providers } from "../providers/service.js";

function sameSecret(given: string, expected: string | undefined): boolean {
  if (!expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Endpoints providers call when a user's data changes. They carry no session:
 * each is protected by a secret only the provider and this instance know.
 * They store what arrived, queue the work and answer at once.
 */
export function webhookRoutes(providers: Providers, config: Config) {
  const app = new Hono();
  app.use("*", bodyLimit({ maxSize: 32 * 1024 * 1024 }));

  // Garmin does not sign its pushes, so the secret is part of the address registered with Garmin.
  app.post("/garmin/:secret", async (c) => {
    if (!sameSecret(c.req.param("secret"), config.garmin?.webhookSecret)) return c.json({ error: "not_found" }, 404);
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "invalid_json" }, 400);
    const parts = [];
    for (const [kind, items] of Object.entries(body)) {
      if (!Array.isArray(items)) continue;
      // One push can hold several users' items; each user's share is stored and handled separately.
      const byUser = new Map<string, unknown[]>();
      for (const item of items as Array<{ userId?: unknown }>) {
        if (typeof item?.userId !== "string") continue;
        byUser.set(item.userId, [...(byUser.get(item.userId) ?? []), item]);
      }
      for (const [externalUserId, userItems] of byUser) parts.push({ externalUserId, kind, items: userItems });
    }
    await providers.receivePush("garmin", parts);
    return c.json({ ok: true });
  });

  // Intervals.icu sends its secret in the body and only announces that something changed; the data is then pulled.
  app.post("/intervals_icu", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { secret?: unknown; events?: Array<{ athlete_id?: unknown }> } | null;
    if (!body || typeof body.secret !== "string" || !sameSecret(body.secret, config.intervals?.webhookSecret)) return c.json({ error: "not_found" }, 404);
    const athletes = (Array.isArray(body.events) ? body.events : []).map((event) => event?.athlete_id).filter((id): id is string | number => typeof id === "string" || typeof id === "number");
    await providers.syncExternalUsers("intervals_icu", athletes.map(String));
    return c.json({ ok: true });
  });

  return app;
}
