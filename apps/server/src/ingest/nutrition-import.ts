import { randomUUID } from "node:crypto";
import type { ImportApp } from "@supabody/shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { dataSources, events, mealImportMeals, mealImports } from "../db/schema/index.js";
import { keyedExternalId } from "./nutrition.js";

/**
 * Bookkeeping for food diary imports: which import a meal belongs to, which meals
 * are already there, and taking a whole import back. The meals themselves are
 * written by createMeal (nutrition.ts) like any other meal.
 */

export type MealImport = typeof mealImports.$inferSelect;

export async function openMealImport(db: Db, userId: string, app: ImportApp): Promise<MealImport> {
  const [row] = await db.insert(mealImports).values({ userId, app }).returning();
  return row!;
}

export async function getMealImport(db: Db, userId: string, id: string): Promise<MealImport | null> {
  const [row] = await db.select().from(mealImports).where(and(eq(mealImports.id, id), eq(mealImports.userId, userId)));
  return row ?? null;
}

/** Counts meals written into an import; returns the new total. */
export async function addToMealImport(db: Db, id: string, meals: number): Promise<number> {
  const [row] = await db.update(mealImports).set({ meals: sql`${mealImports.meals} + ${meals}` }).where(eq(mealImports.id, id)).returning({ meals: mealImports.meals });
  return row!.meals;
}

/** Every import of the user with the ids of its meals, for the account export. */
export async function mealImportsExport(db: Db, userId: string): Promise<Array<Omit<MealImport, "userId"> & { mealIds: string[] }>> {
  const imports = await db.select().from(mealImports).where(eq(mealImports.userId, userId)).orderBy(mealImports.createdAt);
  if (imports.length === 0) return [];
  const links = await db
    .select({ importId: mealImportMeals.importId, eventId: mealImportMeals.eventId })
    .from(mealImportMeals)
    .innerJoin(mealImports, eq(mealImports.id, mealImportMeals.importId))
    .where(eq(mealImports.userId, userId));
  const byImport = new Map<string, string[]>();
  for (const link of links) byImport.set(link.importId, [...(byImport.get(link.importId) ?? []), link.eventId]);
  return imports.map(({ userId: _owner, ...row }) => ({ ...row, mealIds: byImport.get(row.id) ?? [] }));
}

export interface KnownMeal {
  id: string;
  deleted: boolean;
}

/** Of these idempotency keys, the ones a meal was already written with (deleted or not). */
export async function findMealsByKeys(db: Db, userId: string, keys: string[]): Promise<Map<string, KnownMeal>> {
  const found = new Map<string, KnownMeal>();
  if (keys.length === 0) return found;
  const byExternalId = new Map(keys.map((key) => [keyedExternalId(key), key]));
  const rows = await db
    .select({ id: events.id, externalId: events.externalId, deletedAt: events.deletedAt })
    .from(events)
    .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
    .where(and(eq(events.userId, userId), eq(dataSources.provider, "assistant"), eq(events.category, "meal"), inArray(events.externalId, [...byExternalId.keys()])));
  for (const row of rows) found.set(byExternalId.get(row.externalId!)!, { id: row.id, deleted: row.deletedAt !== null });
  return found;
}

/** Of these meal ids, the ones this user has (deleted or not). Ids must be UUIDs. */
export async function findMealsByIds(db: Db, userId: string, ids: string[]): Promise<Map<string, KnownMeal>> {
  const found = new Map<string, KnownMeal>();
  if (ids.length === 0) return found;
  const rows = await db.select({ id: events.id, deletedAt: events.deletedAt }).from(events).where(and(eq(events.userId, userId), eq(events.category, "meal"), inArray(events.id, ids)));
  for (const row of rows) found.set(row.id, { id: row.id, deleted: row.deletedAt !== null });
  return found;
}

/**
 * Takes an import back: its meals are deleted like any deleted meal (kept, hidden), and
 * their idempotency keys are given up so the same file can be imported again afterwards.
 * Meals the user had already deleted one by one are left as they are. Returns how many
 * meals were removed.
 */
export async function undoMealImport(db: Db, userId: string, importId: string): Promise<number> {
  return db.transaction(async (tx) => {
    const marked = await tx.update(mealImports).set({ undoneAt: new Date() }).where(and(eq(mealImports.id, importId), eq(mealImports.userId, userId), isNull(mealImports.undoneAt))).returning({ id: mealImports.id });
    if (marked.length === 0) return 0;
    const meals = await tx
      .select({ id: events.id })
      .from(mealImportMeals)
      .innerJoin(events, eq(events.id, mealImportMeals.eventId))
      .where(and(eq(mealImportMeals.importId, importId), eq(events.userId, userId), isNull(events.deletedAt)));
    const now = new Date();
    // One statement per batch of ids keeps the parameter list short for imports of thousands of meals.
    for (let at = 0; at < meals.length; at += 500) {
      const ids = meals.slice(at, at + 500).map((meal) => meal.id);
      await tx
        .update(events)
        .set({ deletedAt: now, updatedAt: now, externalId: sql`'undone:' || ${randomUUID()} || ':' || ${events.id}::text` })
        .where(inArray(events.id, ids));
    }
    return meals.length;
  });
}
