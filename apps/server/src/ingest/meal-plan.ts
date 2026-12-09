import type { MealType } from "@supabody/shared";
import { and, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type PlannedMealStatus, type SavedMealItem, plannedMeals } from "../db/schema/index.js";
import { DuplicateEntryError } from "./nutrition.js";

/**
 * The only code that writes planned meals. A planned meal is never an event, so nothing here
 * touches totals; confirm_planned_meal logs it through createMeal and then marks the plan logged.
 */

export interface PlannedMealValues {
  plannedDate: string;
  plannedTime: string | null;
  mealType: MealType;
  name: string;
  note: string | null;
  itemised: boolean;
  savedMealId: string | null;
  items: SavedMealItem[];
}

/** A stored planned meal: what undo needs to put one back as it was. */
export interface PlannedMealRecord extends PlannedMealValues {
  id: string;
  status: PlannedMealStatus;
  loggedEventId: string | null;
  idempotencyKey: string | null;
}

/** Days past its date after which a planned meal is removed, logged or not. */
export const PLANNED_MEAL_KEEP_DAYS = 7;

const isUniqueViolation = (error: unknown): boolean => {
  for (let current = error as { code?: string; cause?: unknown } | undefined; current; current = current.cause as typeof current) if (current.code === "23505") return true;
  return false;
};

/** All of them or none. With a key, it goes on the first row only: the batch is found again by it. */
export async function insertPlannedMeals(db: Db, userId: string, meals: PlannedMealValues[], idempotencyKey?: string): Promise<string[]> {
  try {
    return await db.transaction(async (tx) => {
      const rows = await tx
        .insert(plannedMeals)
        .values(meals.map((meal, index) => ({ userId, ...meal, idempotencyKey: index === 0 ? (idempotencyKey ?? null) : null })))
        .returning({ id: plannedMeals.id });
      return rows.map((row) => row.id);
    });
  } catch (error) {
    if (idempotencyKey && isUniqueViolation(error)) throw new DuplicateEntryError();
    throw error;
  }
}

export async function updatePlannedMeal(db: Db, userId: string, id: string, values: Partial<Pick<PlannedMealValues, "plannedDate" | "plannedTime" | "mealType" | "name" | "note">>): Promise<void> {
  await db.update(plannedMeals).set({ ...values, updatedAt: new Date() }).where(and(eq(plannedMeals.id, id), eq(plannedMeals.userId, userId)));
}

export async function deletePlannedMeals(db: Db, userId: string, ids: string[]): Promise<void> {
  if (ids.length) await db.delete(plannedMeals).where(and(eq(plannedMeals.userId, userId), inArray(plannedMeals.id, ids)));
}

/** Writes a planned meal back exactly as recorded, with its id: how undo restores one. */
export async function putPlannedMeal(db: Db, userId: string, record: PlannedMealRecord): Promise<void> {
  const { id, ...values } = record;
  await db
    .insert(plannedMeals)
    .values({ id, userId, ...values })
    .onConflictDoUpdate({ target: plannedMeals.id, set: { ...values, updatedAt: new Date() } });
}

/**
 * Marks an open plan as being logged, so two confirms at once cannot both log it. Returns false
 * when it was not open. The event id is filled in by setPlannedMealLogged once the meal exists.
 */
export async function claimPlannedMeal(db: Db, userId: string, id: string): Promise<boolean> {
  const rows = await db
    .update(plannedMeals)
    .set({ status: "logged", updatedAt: new Date() })
    .where(and(eq(plannedMeals.id, id), eq(plannedMeals.userId, userId), eq(plannedMeals.status, "planned")))
    .returning({ id: plannedMeals.id });
  return rows.length > 0;
}

export async function setPlannedMealLogged(db: Db, userId: string, id: string, loggedEventId: string | null): Promise<void> {
  await db
    .update(plannedMeals)
    .set({ status: loggedEventId ? "logged" : "planned", loggedEventId, updatedAt: new Date() })
    .where(and(eq(plannedMeals.id, id), eq(plannedMeals.userId, userId)));
}

/**
 * Removes planned meals a week past their date, for every user. Dates are the user's local
 * dates, so the cut-off has a day to spare for time zones ahead of UTC.
 */
export async function purgeOldPlannedMeals(db: Db, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - (PLANNED_MEAL_KEEP_DAYS + 1) * 86_400_000).toISOString().slice(0, 10);
  const removed = await db.delete(plannedMeals).where(lt(plannedMeals.plannedDate, cutoff)).returning({ id: plannedMeals.id });
  return removed.length;
}
