import { Hono } from "hono";
import { disconnectAssistant, listAssistants } from "../auth/assistants.js";
import type { Db } from "../db/client.js";
import type { AppEnv } from "./context.js";

/** The assistants the signed-in user has connected, and a way to disconnect one of them. */
export function assistantRoutes(db: Db) {
  return new Hono<AppEnv>()
    .get("/", async (c) => c.json({ assistants: await listAssistants(db, c.get("user").id) }))
    // The id is whatever the assistant registered as; for some assistants that is a web address, so it travels URL-encoded.
    .delete("/:clientId", async (c) => {
      const removed = await disconnectAssistant(db, c.get("user").id, c.req.param("clientId"));
      if (!removed) return c.json({ error: "not_found", message: "That assistant is not connected." }, 404);
      return c.json({ ok: true });
    });
}
