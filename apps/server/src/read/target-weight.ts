import type { Db } from "../db/client.js";
import { getGoalHistory, goalsOn } from "./nutrition.js";

/**
 * The user's target weight in kilograms on a local date, or null when none is set.
 *
 * This is the one seam between the weight trend and nutrition goals: the target is
 * part of the dated nutrition goals (set_nutrition_goals), so it has a history and
 * the value in force on `localDate` is returned.
 */
export async function targetWeightKg(db: Db, userId: string, localDate: string): Promise<number | null> {
  return goalsOn(await getGoalHistory(db, userId), localDate)?.targetWeightKg ?? null;
}
