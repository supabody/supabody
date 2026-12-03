import type { Context, MiddlewareHandler } from "hono";
import type { z } from "zod";
import { type Auth, type SessionUser, getSessionUser } from "../auth/index.js";

export type AppEnv = { Variables: { user: SessionUser } };

export function requireUser(auth: Auth): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = await getSessionUser(auth, c.req.raw.headers);
    if (!user) return c.json({ error: "unauthenticated" }, 401);
    c.set("user", user);
    await next();
  };
}

/** Parses a JSON body with a Zod schema; returns a 400 response when it does not match. */
export async function parseBody<T extends z.ZodType>(
  c: Context,
  schema: T,
): Promise<{ ok: true; data: z.infer<T> } | { ok: false; response: Response }> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { ok: false, response: c.json({ error: "invalid_json" }, 400) };
  }
  const result = schema.safeParse(body);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
    return { ok: false, response: c.json({ error: "invalid_body", issues }, 400) };
  }
  return { ok: true, data: result.data };
}
