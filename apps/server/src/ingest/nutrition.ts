import { randomUUID } from "node:crypto";
import { type AlcoholUnit, type MealType, NUTRITION_GOAL_KEYS, type NutrientValues, type NutritionGoalValues, type OtherNutrientValues } from "@dynadash/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  type SavedMealItem, dataSources, events, hydrationDetails, mealDetails, mealImportMeals, mealItemNutrients, mealItems, nutritionGoals, profiles, savedMeals, userFoods,
} from "../db/schema/index.js";
import { localDateAtOffset } from "./time.js";

/**
 * The only code that writes nutrition data (meals, water, saved meals, custom
 * foods, goals). It is called by the assistant's MCP tools; the web API never
 * writes here.
 */

export interface MealItemRecord extends SavedMealItem {
  id: string;
}

/** A meal exactly as stored: enough to put it back as it was. */
export interface MealRecord {
  id: string;
  name: string | null;
  /** When it was eaten (UTC instant). */
  at: string;
  utcOffsetSeconds: number;
  timeZone: string | null;
  mealType: MealType;
  note: string | null;
  itemised: boolean;
  savedMealId: string | null;
  items: MealItemRecord[];
}

export interface EntryTime {
  instant: Date;
  utcOffsetSeconds: number;
}

/** The single data source that holds everything this user's assistants enter. */
async function assistantSourceId(db: Db, userId: string): Promise<string> {
  const [row] = await db
    .insert(dataSources)
    .values({ userId, provider: "assistant", key: "default" })
    .onConflictDoUpdate({ target: [dataSources.userId, dataSources.provider, dataSources.key], set: { connectionId: null } })
    .returning({ id: dataSources.id });
  return row!.id;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function insertItems(tx: Tx, userId: string, eventId: string, items: MealItemRecord[]): Promise<void> {
  if (items.length === 0) return;
  await tx.insert(mealItems).values(
    items.map((item, position) => ({
      id: item.id, userId, eventId, position, name: item.name, quantity: item.quantity, unit: item.unit, foodSource: item.foodSource, foodId: item.foodId, barcode: item.barcode, ...item.nutrients,
      nutrientSources: item.nutrientSources ?? null,
    })),
  );
  const tail = items.flatMap((item) => Object.entries(item.otherNutrients).map(([nutrient, amount]) => ({ mealItemId: item.id, nutrient, amount: amount! })));
  if (tail.length) await tx.insert(mealItemNutrients).values(tail);
}

/** How a caller's idempotency key is kept: as the entry's external id, which is unique per source and category. */
export const keyedExternalId = (key: string) => `key:${key}`;

/**
 * The meal or water entry already written with this idempotency key, deleted or not;
 * null when the key is new. Lets a re-sent call return the first result instead of
 * writing twice.
 */
export async function findEntryByKey(db: Db, userId: string, category: "meal" | "hydration", key: string): Promise<{ id: string; deleted: boolean } | null> {
  const [row] = await db
    .select({ id: events.id, deletedAt: events.deletedAt })
    .from(events)
    .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
    .where(and(eq(events.userId, userId), eq(dataSources.provider, "assistant"), eq(events.category, category), eq(events.externalId, keyedExternalId(key))));
  return row ? { id: row.id, deleted: row.deletedAt !== null } : null;
}

/** Thrown when two calls with the same idempotency key race: the other one wrote the entry. */
export class DuplicateEntryError extends Error {}
const isUniqueViolation = (error: unknown): boolean => {
  for (let current = error as { code?: string; cause?: unknown } | undefined; current; current = current.cause as typeof current) if (current.code === "23505") return true;
  return false;
};

export async function createMeal(
  db: Db,
  userId: string,
  meal: {
    at: EntryTime; timeZone: string | null; name: string | null; mealType: MealType; note: string | null; itemised: boolean; savedMealId?: string | null; items: SavedMealItem[];
    /** The diary import this meal is part of (see nutrition-import.ts). */
    importId?: string | undefined;
    /** Makes a repeat of the same call a no-op: check findEntryByKey first. */
    idempotencyKey?: string | undefined;
  },
): Promise<MealRecord> {
  const dataSourceId = await assistantSourceId(db, userId);
  const items = meal.items.map((item) => ({ ...item, id: randomUUID() }));
  const id = await db.transaction(async (tx) => {
    const [event] = await tx
      .insert(events)
      .values({
        userId, dataSourceId, externalId: meal.idempotencyKey ? keyedExternalId(meal.idempotencyKey) : randomUUID(), category: "meal", name: meal.name, startAt: meal.at.instant, endAt: meal.at.instant,
        utcOffsetSeconds: meal.at.utcOffsetSeconds, timeZone: meal.timeZone, localDate: localDateAtOffset(meal.at.instant, meal.at.utcOffsetSeconds), entryMethod: "assistant",
      })
      .returning({ id: events.id });
    await tx.insert(mealDetails).values({ eventId: event!.id, mealType: meal.mealType, note: meal.note, itemised: meal.itemised, savedMealId: meal.savedMealId ?? null });
    await insertItems(tx, userId, event!.id, items);
    if (meal.importId) await tx.insert(mealImportMeals).values({ eventId: event!.id, importId: meal.importId });
    return event!.id;
  }).catch((error: unknown) => {
    if (meal.idempotencyKey && isUniqueViolation(error)) throw new DuplicateEntryError();
    throw error;
  });
  return {
    id, name: meal.name, at: meal.at.instant.toISOString(), utcOffsetSeconds: meal.at.utcOffsetSeconds, timeZone: meal.timeZone, mealType: meal.mealType, note: meal.note,
    itemised: meal.itemised, savedMealId: meal.savedMealId ?? null, items,
  };
}

/** Makes a stored meal match the given record: its time, labels and its full list of items (ids kept). */
export async function replaceMeal(db: Db, userId: string, meal: MealRecord): Promise<void> {
  const at = new Date(meal.at);
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(events)
      .set({ name: meal.name, startAt: at, endAt: at, utcOffsetSeconds: meal.utcOffsetSeconds, timeZone: meal.timeZone, localDate: localDateAtOffset(at, meal.utcOffsetSeconds), updatedAt: new Date() })
      .where(and(eq(events.id, meal.id), eq(events.userId, userId), eq(events.category, "meal")))
      .returning({ id: events.id });
    if (updated.length === 0) return;
    await tx.update(mealDetails).set({ mealType: meal.mealType, note: meal.note, itemised: meal.itemised, savedMealId: meal.savedMealId }).where(eq(mealDetails.eventId, meal.id));
    await tx.delete(mealItems).where(eq(mealItems.eventId, meal.id));
    await insertItems(tx, userId, meal.id, meal.items);
  });
}

/** Hides or restores a meal or water entry. Deleted entries are kept so the deletion can be undone. */
export async function setNutritionEventDeleted(db: Db, userId: string, id: string, deleted: boolean): Promise<void> {
  await db
    .update(events)
    .set({ deletedAt: deleted ? new Date() : null, updatedAt: new Date() })
    .where(and(eq(events.id, id), eq(events.userId, userId), inArray(events.category, ["meal", "hydration"])));
}

export async function createWater(db: Db, userId: string, entry: { at: EntryTime; timeZone: string; volumeMl: number; idempotencyKey?: string | undefined }): Promise<string> {
  const dataSourceId = await assistantSourceId(db, userId);
  return db.transaction(async (tx) => {
    const [event] = await tx
      .insert(events)
      .values({
        userId, dataSourceId, externalId: entry.idempotencyKey ? keyedExternalId(entry.idempotencyKey) : randomUUID(), category: "hydration", startAt: entry.at.instant, endAt: entry.at.instant,
        utcOffsetSeconds: entry.at.utcOffsetSeconds, timeZone: entry.timeZone, localDate: localDateAtOffset(entry.at.instant, entry.at.utcOffsetSeconds), entryMethod: "assistant",
      })
      .returning({ id: events.id });
    await tx.insert(hydrationDetails).values({ eventId: event!.id, volumeMl: entry.volumeMl });
    return event!.id;
  }).catch((error: unknown) => {
    if (entry.idempotencyKey && isUniqueViolation(error)) throw new DuplicateEntryError();
    throw error;
  });
}

export interface UserFoodValues {
  name: string;
  brand: string | null;
  barcode: string | null;
  servingQuantity: number;
  servingUnit: string;
  nutrients: NutrientValues;
  otherNutrients: OtherNutrientValues;
}

const foodColumns = (food: UserFoodValues) => ({
  name: food.name, brand: food.brand, barcode: food.barcode, servingQuantity: food.servingQuantity, servingUnit: food.servingUnit, ...food.nutrients, otherNutrients: food.otherNutrients,
});

/** Creates a custom food, or with an id replaces (or restores) the one with that id. */
export async function putUserFood(db: Db, userId: string, food: UserFoodValues, id?: string): Promise<string> {
  if (id) {
    const updated = await db.update(userFoods).set({ ...foodColumns(food), updatedAt: new Date() }).where(and(eq(userFoods.id, id), eq(userFoods.userId, userId))).returning({ id: userFoods.id });
    if (updated.length) return id;
  }
  const [row] = await db.insert(userFoods).values({ ...(id ? { id } : {}), userId, ...foodColumns(food) }).returning({ id: userFoods.id });
  return row!.id;
}

export async function deleteUserFood(db: Db, userId: string, id: string): Promise<void> {
  await db.delete(userFoods).where(and(eq(userFoods.id, id), eq(userFoods.userId, userId)));
}

export interface SavedMealValues {
  name: string;
  mealType: MealType | null;
  note: string | null;
  itemised: boolean;
  items: SavedMealItem[];
}

export async function putSavedMeal(db: Db, userId: string, meal: SavedMealValues, id?: string): Promise<string> {
  const values = { name: meal.name, mealType: meal.mealType, note: meal.note, itemised: meal.itemised, items: meal.items };
  if (id) {
    const updated = await db.update(savedMeals).set({ ...values, updatedAt: new Date() }).where(and(eq(savedMeals.id, id), eq(savedMeals.userId, userId))).returning({ id: savedMeals.id });
    if (updated.length) return id;
  }
  const [row] = await db.insert(savedMeals).values({ ...(id ? { id } : {}), userId, ...values }).returning({ id: savedMeals.id });
  return row!.id;
}

export async function deleteSavedMeal(db: Db, userId: string, id: string): Promise<void> {
  await db.delete(savedMeals).where(and(eq(savedMeals.id, id), eq(savedMeals.userId, userId)));
}

/**
 * Records daily targets from a date. Values not given carry over from the entry in
 * force before that date; null clears a target. Returns the stored values and the
 * values that entry had before, if it existed.
 */
export async function setNutritionGoals(db: Db, userId: string, effectiveFrom: string, input: Partial<NutritionGoalValues>) {
  const rows = await db.select().from(nutritionGoals).where(eq(nutritionGoals.userId, userId)).orderBy(nutritionGoals.effectiveFrom);
  const sameDay = rows.find((row) => row.effectiveFrom === effectiveFrom) ?? null;
  const inherited = sameDay ?? rows.findLast((row) => row.effectiveFrom < effectiveFrom);
  const values = Object.fromEntries(NUTRITION_GOAL_KEYS.map((key) => [key, input[key] !== undefined ? input[key] : (inherited?.[key] ?? null)])) as NutritionGoalValues;
  await db.insert(nutritionGoals).values({ userId, effectiveFrom, ...values }).onConflictDoUpdate({ target: [nutritionGoals.userId, nutritionGoals.effectiveFrom], set: values });
  const previous = sameDay ? (Object.fromEntries(NUTRITION_GOAL_KEYS.map((key) => [key, sameDay[key]])) as NutritionGoalValues) : null;
  return { stored: values, previous };
}

export async function deleteNutritionGoals(db: Db, userId: string, effectiveFrom: string): Promise<void> {
  await db.delete(nutritionGoals).where(and(eq(nutritionGoals.userId, userId), eq(nutritionGoals.effectiveFrom, effectiveFrom)));
}

export interface AlcoholSetting {
  alcoholTracking: boolean;
  alcoholUnit: AlcoholUnit;
}

/** Whether alcohol is shown and in which unit. Switching it off hides the figures; nothing stored is removed. */
export async function setAlcoholSetting(db: Db, userId: string, setting: AlcoholSetting): Promise<void> {
  await db.insert(profiles).values({ userId, ...setting }).onConflictDoUpdate({ target: profiles.userId, set: { ...setting, updatedAt: new Date() } });
}
