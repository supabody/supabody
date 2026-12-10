import { CURRENT_POLICY_VERSION, type Consent, consentCategorySchema, consentUpdateSchema } from "@supabody/shared";
import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { disconnectAllAssistants } from "../auth/assistants.js";
import type { Db } from "../db/client.js";
import { consentEvents } from "../db/schema/index.js";
import { eraseCategory, isDataCategory } from "../ingest/erase.js";
import { type AppEnv, parseBody } from "./context.js";

/** Latest decision per category. Categories never decided are absent. */
export async function readConsents(db: Db, userId: string): Promise<Consent[]> {
  const rows = await db
    .selectDistinctOn([consentEvents.category])
    .from(consentEvents)
    .where(eq(consentEvents.userId, userId))
    .orderBy(consentEvents.category, desc(consentEvents.decidedAt));
  return rows.flatMap((row) => {
    const category = consentCategorySchema.safeParse(row.category);
    if (!category.success) return [];
    return [
      {
        category: category.data,
        granted: row.granted,
        policyVersion: row.policyVersion,
        decidedAt: row.decidedAt.toISOString(),
      },
    ];
  });
}

export function consentRoutes(db: Db) {
  return new Hono<AppEnv>()
    .get("/", async (c) => c.json({ policyVersion: CURRENT_POLICY_VERSION, consents: await readConsents(db, c.get("user").id) }))
    .post("/", async (c) => {
      const body = await parseBody(c, consentUpdateSchema);
      if (!body.ok) return body.response;
      const userId = c.get("user").id;
      const { category, granted } = body.data;
      await db.transaction(async (tx) => {
        await tx.insert(consentEvents).values({ userId, category, granted, policyVersion: CURRENT_POLICY_VERSION });
        // Withdrawing a category ends its processing: what Supabody holds in it is deleted with the decision.
        if (!granted && isDataCategory(category)) await eraseCategory(tx, userId, category);
      });
      // Every assistant loses its tokens, so access ends now rather than when a token expires.
      if (!granted && category === "assistant_access") await disconnectAllAssistants(db, userId);
      return c.json({ policyVersion: CURRENT_POLICY_VERSION, consents: await readConsents(db, userId) });
    });
}
