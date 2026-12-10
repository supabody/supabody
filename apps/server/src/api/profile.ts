import { type Profile, defaultProfile, profileUpdateSchema } from "@supabody/shared";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Db } from "../db/client.js";
import { profiles } from "../db/schema/index.js";
import { type AppEnv, parseBody } from "./context.js";

export async function readProfile(db: Db, userId: string): Promise<Profile> {
  const [row] = await db.select().from(profiles).where(eq(profiles.userId, userId));
  if (!row) return defaultProfile;
  return {
    displayName: row.displayName,
    birthDate: row.birthDate,
    sex: row.sex,
    gender: row.gender,
    city: row.city,
    country: row.country,
    timeZone: row.timeZone,
    unitSystem: row.unitSystem,
    weightUnit: row.weightUnit,
    lengthUnit: row.lengthUnit,
    weightStepKg: row.weightStepKg,
    alcoholTracking: row.alcoholTracking,
    alcoholUnit: row.alcoholUnit,
    widgetsEnabled: row.widgetsEnabled,
    widgetsExpanded: row.widgetsExpanded,
  };
}

export function profileRoutes(db: Db) {
  return new Hono<AppEnv>()
    .get("/", async (c) => c.json(await readProfile(db, c.get("user").id)))
    .patch("/", async (c) => {
      const body = await parseBody(c, profileUpdateSchema);
      if (!body.ok) return body.response;
      const userId = c.get("user").id;
      // Drop keys that were not sent, so they keep their stored value.
      const changes = Object.fromEntries(Object.entries(body.data).filter(([, value]) => value !== undefined));
      await db
        .insert(profiles)
        .values({ userId, ...changes })
        .onConflictDoUpdate({ target: profiles.userId, set: { ...changes, updatedAt: new Date() } });
      return c.json(await readProfile(db, userId));
    });
}
