import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { METRIC_TYPES } from "@dynadash/shared";
import { sql } from "drizzle-orm";
import { createDb } from "./client.js";
import { metricTypes } from "./schema/index.js";

/** Finds the migrations folder both from source (src/db) and from the bundle (dist). */
function migrationsFolder(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, "../../migrations"), path.join(here, "../migrations")]) {
    if (existsSync(path.join(candidate, "meta/_journal.json"))) return candidate;
  }
  throw new Error("Could not find the migrations folder");
}

export async function runMigrations(databaseUrl: string): Promise<void> {
  const { db, pool } = createDb(databaseUrl);
  try {
    await migrate(db, { migrationsFolder: migrationsFolder() });
    // The metric catalogue lives in code (packages/shared); the table mirrors it so SQL queries and exports can name metrics.
    await db
      .insert(metricTypes)
      .values(METRIC_TYPES.map(({ id, code, unit, kind, category, label }) => ({ id, code, unit, kind, category, label })))
      .onConflictDoUpdate({ target: metricTypes.id, set: { code: sql`excluded.code`, unit: sql`excluded.unit`, kind: sql`excluded.kind`, category: sql`excluded.category`, label: sql`excluded.label` } });
  } finally {
    await pool.end();
  }
}
