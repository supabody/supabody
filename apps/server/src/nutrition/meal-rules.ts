import {
  ALL_OR_NONE_NUTRIENTS, HEADLINE_KEYS, HEADLINE_NUTRIENTS, type HeadlineNutrient, type MealNutrientSources, type NutrientSource, type NutrientSources, type NutrientValues, REQUIRED_ITEM_NUTRIENTS,
  type StatedSource, mealNutrientSources,
} from "@supabody/shared";
import type { SavedMealItem } from "../db/schema/index.js";

/**
 * The rules every meal write goes through, whoever writes it (the assistant's tools
 * today, an import later): which figures an item must carry, how figures relate to
 * each other, and where each figure is recorded as coming from. Pure: no database.
 */

/** A refusal whose message is meant for the caller: it says what is wrong and what to send instead. */
export class NutritionRuleError extends Error {}

/** The most one meal or one item can hold. These catch slips such as grams sent as milligrams, not unusual meals. */
export const NUTRIENT_LIMITS: NutrientValues & Record<HeadlineNutrient, number> = {
  energyKcal: 20_000, proteinG: 5000, carbsG: 5000, fatG: 5000, fibreG: 5000, sugarG: 5000, addedSugarG: 5000, saturatedFatG: 5000, transFatG: 5000, sodiumMg: 20_000, caffeineMg: 5000, alcoholG: 500,
};
export const MAX_ITEMS_PER_MEAL = 30;
export const MAX_SAVED_MEALS = 200;
export const MAX_SERVINGS = 20;
/** Open planned meals one user may have at a time. */
export const MAX_PLANNED_MEALS = 300;
/** Meals one plan_meal call may plan. */
export const MAX_PLANNED_PER_CALL = 30;

const UNIT: Record<HeadlineNutrient, string> = Object.fromEntries(HEADLINE_NUTRIENTS.map((nutrient) => [nutrient.key, nutrient.unit])) as Record<HeadlineNutrient, string>;
const two = (value: number) => Number(value.toFixed(2));
const itemLabel = (index: number, name: string) => `item ${index + 1} ("${name}")`;

/** Shows two figures with just enough decimals to tell them apart (10.04 against 10 must not read "10 is more than 10"). */
function apart(a: number, b: number): [string, string] {
  for (let places = 1; places < 6; places++) {
    const [x, y] = [Number(a.toFixed(places)), Number(b.toFixed(places))];
    if (x !== y) return [String(x), String(y)];
  }
  return [String(a), String(b)];
}

const ADDED_SUGAR_HELP =
  "Added sugar is the part of sugarG added in processing or preparation: 0 for whole fruit, vegetables, plain milk, plain yoghurt, meat, fish, eggs, rice and 100% fruit juice; all of the sugar in a soft drink.";

/** Added sugar is part of sugar; it is never clamped, the caller has to correct it. */
function checkSugarPair(where: string, nutrients: NutrientValues): void {
  const { sugarG, addedSugarG } = nutrients;
  if (sugarG !== null && addedSugarG !== null && addedSugarG > sugarG) {
    const [added, sugar] = apart(addedSugarG, sugarG);
    throw new NutritionRuleError(`${where}: addedSugarG (${added} g) is more than sugarG (${sugar} g). Added sugar is part of sugar; correct the figures. Nothing was saved.`);
  }
  if (sugarG !== null && addedSugarG === null) {
    throw new NutritionRuleError(`${where} has sugarG but no addedSugarG. Give addedSugarG whenever sugarG is given (an estimate is fine). ${ADDED_SUGAR_HELP} Nothing was saved.`);
  }
}

export interface CheckedMeal {
  /** Things worth telling the user that did not stop the save. */
  notes: string[];
  /** Of fibre, sugar and added sugar: the ones this meal has no figure for. */
  notMeasured: HeadlineNutrient[];
}

/**
 * Checks the full list of items a meal or saved meal will hold. `itemised: false` is a
 * meal given as totals only: its single item needs energy, not all four main figures
 * (`subject` names it in messages; a custom food is checked the same way).
 * Throws NutritionRuleError naming the items at fault.
 */
export function checkMealItems(items: Array<Pick<SavedMealItem, "name" | "nutrients">>, options: { itemised: boolean; subject?: string }): CheckedMeal {
  if (items.length === 0) throw new NutritionRuleError("A meal needs at least one item. To remove the whole meal, use delete_meal.");
  if (items.length > MAX_ITEMS_PER_MEAL) throw new NutritionRuleError(`A meal holds at most ${MAX_ITEMS_PER_MEAL} items; this one would have ${items.length}. Log the rest as a separate meal.`);
  const label = (index: number) => (options.itemised ? itemLabel(index, items[index]!.name) : (options.subject ?? "The meal"));

  items.forEach((item, index) => {
    const required = options.itemised ? REQUIRED_ITEM_NUTRIENTS : (["energyKcal"] as const);
    const lacks = required.filter((key) => item.nutrients[key] === null);
    if (lacks.length) {
      throw new NutritionRuleError(
        options.itemised
          ? `${label(index)} has no ${lacks.join(", ")}. Every item needs energyKcal, proteinG, carbsG and fatG; estimate them when no label or database gives them (0 where the food has none). Nothing was saved.`
          : `${label(index)} has no energyKcal. Give at least the energy (an estimate is fine). Nothing was saved.`,
      );
    }
    for (const key of HEADLINE_KEYS) {
      const value = item.nutrients[key];
      if (value !== null && (!Number.isFinite(value) || value < 0 || value > NUTRIENT_LIMITS[key])) {
        throw new NutritionRuleError(`${label(index)} has ${key} ${value}; it must be between 0 and ${NUTRIENT_LIMITS[key]} ${UNIT[key]}. Check the amount and the unit. Nothing was saved.`);
      }
    }
  });

  for (const key of ALL_OR_NONE_NUTRIENTS) {
    const without = items.flatMap((item, index) => (item.nutrients[key] === null ? [index] : []));
    if (without.length === 0 || without.length === items.length) continue;
    throw new NutritionRuleError(
      `${key} is given for some items but not for ${without.map(label).join(", ")}. A total over only some items would undercount, so give ${key} on every item (estimate it; 0 where the food has none) or on none (null leaves out a figure that came from a food database). Nothing was saved.`,
    );
  }
  items.forEach((item, index) => checkSugarPair(label(index), item.nutrients));

  const totals = Object.fromEntries(
    HEADLINE_KEYS.map((key) => {
      const known = items.flatMap((item) => item.nutrients[key] ?? []);
      return [key, known.length ? two(known.reduce((sum, value) => sum + value, 0)) : null];
    }),
  ) as NutrientValues;
  for (const key of HEADLINE_KEYS) {
    if (totals[key] !== null && totals[key] > NUTRIENT_LIMITS[key]) {
      throw new NutritionRuleError(`This meal comes to ${key} ${totals[key]}, above the most one meal can hold (${NUTRIENT_LIMITS[key]} ${UNIT[key]}). Check the items' amounts and units. Nothing was saved.`);
    }
  }

  const notes: string[] = [];
  // Stored as given: labels round, and some databases list them this way.
  if (totals.saturatedFatG !== null && totals.fatG !== null && totals.saturatedFatG > totals.fatG + 0.1) {
    notes.push(`Saturated fat (${totals.saturatedFatG} g) is more than fat (${totals.fatG} g), although it is part of fat. Both were saved as given; correct them with update_meal if one is wrong.`);
  }
  if (items.some((item) => item.nutrients.caffeineMg !== null && item.nutrients.caffeineMg > 0 && item.nutrients.caffeineMg < 1)) {
    notes.push("caffeineMg is in milligrams; a value under 1 usually means grams were sent. Correct it with update_meal if so.");
  }
  const notMeasured = (["fibreG", "sugarG", "addedSugarG"] as const).filter((key) => totals[key] === null);
  return { notes, notMeasured };
}

// ---------- where figures came from ----------

/** What the caller said about the figures it gave itself: one source for all, with exceptions per nutrient. */
export interface StatedSources {
  source?: StatedSource | undefined;
  sources?: Partial<Record<HeadlineNutrient, StatedSource>> | undefined;
}

/** Labels for figures the caller gave directly. Without a statement a figure is the assistant's estimate. */
export function labelGiven(nutrients: NutrientValues, stated: StatedSources): NutrientSources {
  const labels: NutrientSources = {};
  for (const key of HEADLINE_KEYS) if (nutrients[key] !== null) labels[key] = stated.sources?.[key] ?? stated.source ?? "estimate";
  return labels;
}

/**
 * Labels after an edit. A figure that changed takes the new label; one that is sent again
 * unchanged with a source named takes that source (the user confirming a number); every
 * other figure keeps the label it had, and a figure that is gone loses its label.
 */
export function relabel(before: { nutrients: NutrientValues; nutrientSources?: NutrientSources | null | undefined }, after: NutrientValues, sent: ReadonlySet<HeadlineNutrient>, stated: StatedSources): NutrientSources {
  const labels: NutrientSources = {};
  for (const key of HEADLINE_KEYS) {
    if (after[key] === null) continue;
    const named = stated.sources?.[key] ?? stated.source;
    const kept = before.nutrientSources?.[key];
    if (after[key] !== before.nutrients[key]) labels[key] = named ?? "estimate";
    else if (sent.has(key) && named) labels[key] = named;
    else if (kept) labels[key] = kept;
  }
  return labels;
}

/** Figures copied out of a saved meal keep their labels; ones saved without any are marked as coming from the saved meal. */
export function labelsFromSavedMeal(item: Pick<SavedMealItem, "nutrients" | "nutrientSources">): NutrientSources {
  const labels: NutrientSources = {};
  for (const key of HEADLINE_KEYS) if (item.nutrients[key] !== null) labels[key] = item.nutrientSources?.[key] ?? "saved_meal";
  return labels;
}

const describe = (label: MealNutrientSources[HeadlineNutrient]): string =>
  typeof label === "string" ? label : `mixed: ${label!.mixed.map((part) => `${part.source} ${part.share}%`).join(", ")}`;

/**
 * Sources in the fewest words: one string when every figure has the same source,
 * otherwise each source with the nutrients it covers. Null when nothing is labelled.
 */
export function compactSources(labels: MealNutrientSources | NutrientSources | null | undefined, hidden: ReadonlySet<HeadlineNutrient> = new Set()): string | Record<string, HeadlineNutrient[]> | null {
  const groups: Record<string, HeadlineNutrient[]> = {};
  for (const key of HEADLINE_KEYS) {
    const label = labels?.[key];
    if (label === undefined || hidden.has(key)) continue;
    (groups[describe(label)] ??= []).push(key);
  }
  const names = Object.keys(groups);
  return names.length === 0 ? null : names.length === 1 ? names[0]! : groups;
}

/** A meal's sources, rolled up from its items. */
export const mealSources = (items: Array<Pick<SavedMealItem, "nutrients" | "nutrientSources">>): MealNutrientSources => mealNutrientSources(items, HEADLINE_KEYS);

export type { NutrientSource };
