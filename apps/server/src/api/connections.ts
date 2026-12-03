import { Hono } from "hono";
import { z } from "zod";
import { ConnectError, type Providers, isProviderId } from "../providers/service.js";
import { type AppEnv, parseBody } from "./context.js";

/**
 * Connecting and disconnecting data providers. This is one of the few things the
 * web and mobile apps may change; the data itself arrives through the connection.
 */
export function connectionRoutes(providers: Providers) {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => c.json({ providers: await providers.list(c.get("user").id) }));

  app.post("/:provider/personal", async (c) => {
    const provider = c.req.param("provider");
    if (!isProviderId(provider)) return c.json({ error: "unknown_provider" }, 404);
    const body = await parseBody(c, z.record(z.string(), z.string().max(4096)));
    if (!body.ok) return body.response;
    try {
      await providers.connectPersonal(c.get("user").id, provider, body.data);
    } catch (error) {
      if (error instanceof ConnectError) return c.json({ error: "invalid_credentials", message: error.message }, 400);
      throw error;
    }
    return c.json({ ok: true });
  });

  app.get("/:provider/authorize", (c) => {
    const provider = c.req.param("provider");
    if (!isProviderId(provider)) return c.json({ error: "unknown_provider" }, 404);
    try {
      return c.json({ url: providers.authorizeUrl(c.get("user").id, provider) });
    } catch (error) {
      if (error instanceof ConnectError) return c.json({ error: "not_available", message: error.message }, 400);
      throw error;
    }
  });

  // The provider sends the user's browser back here after they approve or decline.
  app.get("/:provider/callback", async (c) => {
    const provider = c.req.param("provider");
    if (!isProviderId(provider)) return c.redirect("/settings/data-sources");
    try {
      await providers.completeOAuth(c.get("user").id, provider, { code: c.req.query("code"), state: c.req.query("state"), error: c.req.query("error") });
      return c.redirect(`/settings/data-sources?connected=${provider}`);
    } catch (error) {
      if (error instanceof ConnectError) return c.redirect(`/settings/data-sources?error=${encodeURIComponent(error.message)}`);
      throw error;
    }
  });

  app.post("/:provider/sync", async (c) => {
    const provider = c.req.param("provider");
    if (!isProviderId(provider) || !(await providers.requestSync(c.get("user").id, provider))) return c.json({ error: "not_connected" }, 404);
    return c.json({ ok: true });
  });

  app.delete("/:provider", async (c) => {
    const provider = c.req.param("provider");
    if (!isProviderId(provider) || !(await providers.disconnect(c.get("user").id, provider))) return c.json({ error: "not_connected" }, 404);
    return c.json({ ok: true });
  });

  return app;
}
