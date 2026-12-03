import { CURRENT_POLICY_VERSION, type Consent, consentCategorySchema, consentUpdateSchema } from "@supabody/shared";
import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Db } from "../db/client.js";
import { consentEvents } from "../db/schema/index.js";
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
      await db.insert(consentEvents).values({
        userId,
        category: body.data.category,
        granted: body.data.granted,
        policyVersion: CURRENT_POLICY_VERSION,
      });
      return c.json({ policyVersion: CURRENT_POLICY_VERSION, consents: await readConsents(db, userId) });
    });
}
