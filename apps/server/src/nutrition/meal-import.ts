import { createHash } from "node:crypto";
import {
  HEADLINE_KEYS, type ImportApp, type ImportMeal, type NutrientSources, type NutrientValues, type OtherNutrientValues, STATED_SOURCES, type StatedSource, importFingerprint,
  importSource,
} from "@supabody/shared";
import type { SavedMealItem } from "../db/schema/index.js";
import type { EntryTime } from "../ingest/nutrition.js";
import { localDateAtOffset, parseUserTime } from "../ingest/time.js";

/**
 * From a checked imported meal (see checkImportMeal in @supabody/shared) to what the
 * writer stores. Pure: no database.
 *
 * Imported meals do not go through checkMealItems. That check asks an assistant to
 * complete what it logs (all four main figures per item, fibre and the like on every
 * item or none, added sugar with sugar), which it can do by estimating. A file from
 * another app cannot be asked: holding it to those rules would refuse most real
 * exports, and filling the gaps would invent figures. So an imported figure that is
 * missing stays missing, totals report it as incomplete, and a later update_meal that
 * changes figures brings the meal under the normal rules.
 */


/**
 * The idempotency key of an imported meal. `occurrence` counts earlier meals with the
 * same fingerprint in the same call, so two truly identical meals in one file are both
 * kept while a re-send of the file produces the same keys again.
 */
export const importKey = (meal: ImportMeal, occurrence: number): string => `import:${createHash("sha256").update(importFingerprint(meal)).digest("hex").slice(0, 40)}:${occurrence}`;

const isStated = (source: string | undefined): source is StatedSource => (STATED_SOURCES as readonly string[]).includes(source ?? "");

/**
 * The items as stored. Every figure is labelled with the app it came from. A Supabody
 * export says where each figure came from; of those labels only the ones an entry can
 * state itself (label, user, estimate) are kept, because a database label would claim a
 * match that nothing here checked.
 */
export function importedItems(meal: ImportMeal, app: ImportApp): SavedMealItem[] {
  const origin = importSource(app);
  return meal.items.map((item) => {
    const nutrients = Object.fromEntries(HEADLINE_KEYS.map((key) => [key, item[key] ?? null])) as NutrientValues;
    const nutrientSources: NutrientSources = {};
    for (const key of HEADLINE_KEYS) {
      if (nutrients[key] === null) continue;
      const stated = app === "supabody" ? item.sources?.[key] : undefined;
      nutrientSources[key] = isStated(stated) ? stated : origin;
    }
    return {
      name: item.name.trim(), quantity: item.quantity ?? null, unit: item.unit?.trim() || null, foodSource: null, foodId: null, barcode: null, nutrients,
      otherNutrients: (item.otherNutrients ?? {}) as OtherNutrientValues, nutrientSources,
    };
  });
}

/**
 * When the meal was eaten. The date and time are wall-clock values: with an offset from
 * the source they are exact; otherwise they are read in the meal's own zone, or the
 * user's. A meal without a time sits at 12:00. The stored local date is always the date
 * in the file. Returns a message when the time cannot be placed.
 */
export function importedTime(meal: ImportMeal, profileTimeZone: string): { at: EntryTime; timeZone: string | null; usedProfileZone: boolean } | string {
  const timeZone = meal.timeZone ?? profileTimeZone;
  let text = meal.time === undefined ? meal.date : `${meal.date}T${meal.time}`;
  const exact = meal.time !== undefined && meal.utcOffsetMinutes !== undefined;
  if (exact) {
    const minutes = Math.abs(meal.utcOffsetMinutes!);
    text += `${meal.utcOffsetMinutes! < 0 ? "-" : "+"}${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  }
  const at = parseUserTime(text, timeZone);
  if (!at) return `${text} is not a time Supabody can read.`;
  if (localDateAtOffset(at.instant, at.utcOffsetSeconds) !== meal.date) return `${meal.date}${meal.time ? ` ${meal.time}` : ""} does not exist in ${timeZone} (the clocks skipped it). Check the date and time.`;
  // With only an offset from the source there is no zone to name; the user's own may be another.
  return { at, timeZone: exact && meal.timeZone === undefined ? null : timeZone, usedProfileZone: !exact && meal.timeZone === undefined };
}
