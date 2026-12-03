import { z } from "zod";
import type { ImportItem, ImportMeal } from "./diary-import.js";
import { HEADLINE_NUTRIENTS, type HeadlineNutrient, MEAL_TYPES } from "./nutrition.js";

/**
 * The Zod schemas of an imported meal, as the import tools take it. The shapes themselves
 * (ImportItem, ImportMeal) are written out in diary-import.ts, which stays free of Zod so
 * that a chat widget can read a file with it; the checks at the end keep the two equal.
 */

const figure = (help: string) => z.number().nullable().optional().describe(help);
const nutrientFields = Object.fromEntries(HEADLINE_NUTRIENTS.map((nutrient) => [nutrient.key, figure(`${nutrient.label} in ${nutrient.unit}. Leave out when the source has no figure; never send 0 for "unknown".`)])) as Record<
  HeadlineNutrient,
  ReturnType<typeof figure>
>;

/**
 * One food line of an imported meal. The shape is loose on purpose (no ranges): each meal
 * is checked on its own by checkImportMeal, so one bad row is reported instead of the
 * whole call being refused.
 */
export const importItemSchema = z.object({
  line: z.number().int().optional().describe("The line of the source file this item came from."),
  name: z.string().describe("The food, as the source names it."),
  quantity: z.number().nullable().optional().describe("How much, when the source says."),
  unit: z.string().nullable().optional().describe("Unit of the quantity, as the source writes it."),
  ...nutrientFields,
  otherNutrients: z.record(z.string(), z.number()).optional().describe("Other nutrients by Dynadash's codes (e.g. potassium in mg), in that code's unit."),
  sources: z.record(z.string(), z.string()).optional().describe("Only for a Dynadash export: where each figure came from, as the export states it."),
});

export const importMealSchema = z.object({
  line: z.number().int().describe("The line of the source file the meal starts on (1 = first line). Reported back with the result for this meal."),
  date: z.string().describe("Local calendar date, YYYY-MM-DD."),
  time: z.string().optional().describe("Local time of day, HH:MM (24-hour). Leave out when the source has none; the meal is then placed at 12:00."),
  utcOffsetMinutes: z.number().int().optional().describe("Minutes east of UTC, only when the source states an offset for this time."),
  timeZone: z.string().optional().describe("IANA time zone the date and time are in, only when the source states one. Otherwise the user's own zone is used."),
  mealType: z.string().optional().describe(`Which meal it was, when the source says: ${MEAL_TYPES.join(", ")}. Do not guess it from the time.`),
  name: z.string().optional().describe("Title of the meal, when the source has one."),
  note: z.string().optional(),
  totalsOnly: z.boolean().optional().describe("True when the source gives figures for the whole meal and not per food. The meal then has exactly one item holding them."),
  sourceMealId: z.string().optional().describe("Only for a Dynadash export: the meal's id in that export."),
  items: z.array(importItemSchema).describe("The foods of the meal, in the order of the source."),
});

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
// A compile error here means a schema and its written-out shape have drifted apart.
const itemShapeMatches: Same<z.infer<typeof importItemSchema>, ImportItem> = true;
const mealShapeMatches: Same<z.infer<typeof importMealSchema>, ImportMeal> = true;
void itemShapeMatches;
void mealShapeMatches;
