import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/client.js";
import type { Providers } from "../providers/service.js";
import { accounts, consentEvents, users } from "../db/schema/index.js";
import { type AppEnv, parseBody } from "./context.js";
import { exportResponse } from "./export-guard.js";
import { exportStream } from "./export.js";
import { readProfile } from "./profile.js";

const deleteAccountSchema = z.object({
  /** The account's email address, typed out as confirmation. */
  confirmEmail: z.string(),
});

/**
 * The account part of the export: who the user is and what they agreed to.
 * The health data is added by exportStream (src/api/export.ts), which is what
 * the export endpoint serves.
 */
export async function exportUserData(db: Db, userId: string) {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  const linked = await db
    .select({ providerId: accounts.providerId, createdAt: accounts.createdAt })
    .from(accounts)
    .where(eq(accounts.userId, userId));
  const consentHistory = await db
    .select({
      category: consentEvents.category,
      granted: consentEvents.granted,
      policyVersion: consentEvents.policyVersion,
      decidedAt: consentEvents.decidedAt,
    })
    .from(consentEvents)
    .where(eq(consentEvents.userId, userId))
    .orderBy(asc(consentEvents.decidedAt));
  return {
    exportedAt: new Date().toISOString(),
    account: user ? { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt } : null,
    signInMethods: linked,
    profile: await readProfile(db, userId),
    consentHistory,
  };
}

export function accountRoutes(db: Db, providers: Pick<Providers, "disconnectAll">) {
  return new Hono<AppEnv>()
    .get("/", (c) => c.json(c.get("user")))
    .get("/export", async (c) => {
      const userId = c.get("user").id;
      return exportResponse(userId, () => exportStream(db, userId), { "content-type": "application/json; charset=utf-8", "content-disposition": 'attachment; filename="supabody-export.json"', "cache-control": "no-store" });
    })
    .delete("/", async (c) => {
      const body = await parseBody(c, deleteAccountSchema);
      if (!body.ok) return body.response;
      const user = c.get("user");
      if (body.data.confirmEmail.trim().toLowerCase() !== user.email.toLowerCase()) {
        return c.json({ error: "confirmation_mismatch" }, 400);
      }
      // Providers are told first, so none keeps sending data or holding a grant for an account that is gone.
      await providers.disconnectAll(user.id);
      // All user-owned tables reference users with ON DELETE CASCADE.
      await db.delete(users).where(eq(users.id, user.id));
      return c.json({ deleted: true });
    });
}
