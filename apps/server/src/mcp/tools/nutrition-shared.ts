import {
  ALCOHOL_UNIT_NAMES, type GoalLine, HEADLINE_KEYS, type MealType, type HeadlineNutrient, type NutrientSources, type NutrientValues, OTHER_NUTRIENTS, OTHER_NUTRIENT_CODES, type OtherNutrientValues,
  STATED_SOURCES, alcoholDrinks,
} from "@supabody/shared";
import { z } from "zod";
import { FOOD_SOURCES, type SavedMealItem } from "../../db/schema/index.js";
import type { MealRecord } from "../../ingest/nutrition.js";
import { parseUserTime, zoneOffsetSeconds } from "../../ingest/time.js";
import type { FoodFacts, FoodLookup } from "../../nutrition/foods.js";
import {
  type CheckedMeal, MAX_ITEMS_PER_MEAL, MAX_SERVINGS, NUTRIENT_LIMITS, NutritionRuleError, type StatedSources, checkMealItems, compactSources, labelGiven, labelsFromSavedMeal,
  mealSources,
} from "../../nutrition/meal-rules.js";
import { ProviderError } from "../../providers/http.js";
import { type Meal, type NutrientTotals, type UserFood, getNutritionDays, getUserFood, listSavedMeals } from "../../read/nutrition.js";
import { mealLabel } from "../../read/nutrition-search.js";
import { type ToolContext, ToolError } from "../context.js";

/**
 * What the nutrition tools share: input shapes, the step from what an assistant sends
 * to a stored item, and the compact shapes results are returned in.
 */

export const ESTIMATE = "Nutrition figures are estimates, not measurements, and this is not dietary or medical advice.";

export const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Not a valid id");
export const localDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((text) => !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text, "That date does not exist. Use YYYY-MM-DD");
export const when = z.string().describe("When, as local time in the user's time zone (\"2026-12-02T07:30\") or a date. Leave out for \"just now\".");
export const barcode = z.string().regex(/^\d{8,14}$/, "A barcode is 8 to 14 digits");
export const idempotencyKey = z
  .string()
  .min(1)
  .max(255)
  .optional()
  .describe("A key you make up for this one entry (any unique text). If the same call is sent again with the same key, nothing is written twice and the first entry is returned. Use it when a call may be retried.");

const HELP: Record<HeadlineNutrient, string> = {
  energyKcal: "Energy in kilocalories.",
  proteinG: "Protein in grams.",
  carbsG: "Carbohydrate in grams.",
  fatG: "Fat in grams.",
  fibreG: "Fibre in grams.",
  sugarG: "Total sugar in grams. Give addedSugarG with it.",
  addedSugarG: "Added sugar in grams: the part of sugarG added in processing or preparation, never more than sugarG.",
  saturatedFatG: "Saturated fat in grams (part of fatG).",
  transFatG: "Trans fat in grams. Only where the food has a figure.",
  sodiumMg: "Sodium in milligrams, not salt (1 g of salt is about 400 mg sodium).",
  caffeineMg: "Caffeine in milligrams. Only for things that contain caffeine (coffee, tea, cola, energy drinks, chocolate).",
  alcoholG: "Pure alcohol in grams: volume in ml × strength (% vol) ÷ 100 × 0.789. Only for alcoholic drinks.",
};
/** Every nutrient optional; null says \"no figure\", which also drops a figure a food database would have supplied. */
export const nutrientShape = Object.fromEntries(
  HEADLINE_KEYS.map((key) => [key, z.number().min(0).max(NUTRIENT_LIMITS[key]).nullable().optional().describe(HELP[key])]),
) as Record<HeadlineNutrient, z.ZodOptional<z.ZodNullable<z.ZodNumber>>>;

export const otherNutrientsInput = z
  .partialRecord(z.enum(OTHER_NUTRIENT_CODES), z.number().min(0).max(1_000_000))
  .optional()
  .describe(`Other nutrients when known, by code, in these units: ${OTHER_NUTRIENTS.map((nutrient) => `${nutrient.code} (${nutrient.unit})`).join(", ")}.`);

const sourceShape = {
  source: z
    .enum(STATED_SOURCES)
    .optional()
    .describe("Where the figures you give come from: label (read off the pack's nutrition label), user (the user stated the numbers) or estimate (your estimate; the default). Figures Supabody takes from a food reference are labelled with that database automatically."),
  sources: z.partialRecord(z.enum(HEADLINE_KEYS), z.enum(STATED_SOURCES)).optional().describe("Exceptions to \"source\" for single nutrients, e.g. {\"addedSugarG\": \"estimate\"} when the rest is from the label."),
};

export const foodRef = z
  .object({ source: z.enum(FOOD_SOURCES).describe("Where the food comes from, as returned by search_foods."), id: z.string().min(1).max(64).describe("The food's id, as returned by search_foods.") })
  .describe("A food found with search_foods. With quantity and unit, Supabody works out the nutrient figures itself.");

export const itemInput = z.object({
  name: z.string().min(1).max(160).optional().describe("What it was, e.g. \"Oat porridge with milk\". Required unless food is given."),
  quantity: z.number().positive().max(100_000).optional().describe("How much."),
  unit: z.string().min(1).max(24).optional().describe("Unit of the quantity: g, ml, serving, or a household measure such as slice or cup."),
  food: foodRef.optional(),
  barcode: barcode.optional().describe("The product's barcode, when known."),
  ...nutrientShape,
  ...sourceShape,
  otherNutrients: otherNutrientsInput,
});
export type ItemInput = z.infer<typeof itemInput>;
export const itemsInput = z.array(itemInput).min(1).max(MAX_ITEMS_PER_MEAL);

export const totalsInput = z
  .object({ ...nutrientShape, ...sourceShape, otherNutrients: otherNutrientsInput })
  .describe("Figures for the whole meal, when it is not broken into items. energyKcal is required.");
export type TotalsInput = z.infer<typeof totalsInput>;

/** A reference to one item of a saved meal: its position (1 = first) or its exact name. */
export const itemRef = z.union([z.number().int().min(1).max(MAX_ITEMS_PER_MEAL), z.string().min(1).max(160)]);
export type ItemRef = z.infer<typeof itemRef>;

/** What a meal holds, as log_meal and plan_meal take it: items, totals, or a saved meal with its portion. */
export const mealContentShape = {
  items: itemsInput.optional().describe("The foods in the meal."),
  totals: totalsInput.optional(),
  savedMealId: uuid.optional().describe("Use this saved meal."),
  savedMealName: z.string().min(1).max(120).optional().describe("Use the saved meal with exactly this name (upper and lower case do not matter)."),
  servings: z.number().positive().max(MAX_SERVINGS).optional().describe("With a saved meal: how many servings (default 1)."),
  itemAmounts: z
    .array(z.object({ item: itemRef.describe("The item's number in the saved meal (1 = first) or its exact name."), quantity: z.number().positive().max(100_000).describe("The amount this time, in the item's saved unit.") }))
    .min(1)
    .max(MAX_ITEMS_PER_MEAL)
    .optional()
    .describe("With a saved meal: items in another amount than saved. Their figures are scaled to the amount; servings does not apply to them."),
  leaveOut: z.array(itemRef).min(1).max(MAX_ITEMS_PER_MEAL).optional().describe("With a saved meal: items left out this time, by number or exact name."),
};
export type MealContentInput = { [K in keyof typeof mealContentShape]?: z.infer<(typeof mealContentShape)[K]> } & { name?: string | undefined; mealType?: MealType | undefined };

/** A meal's content worked out from what the assistant sent, checked against the rules. */
export interface ResolvedMeal {
  items: SavedMealItem[];
  itemised: boolean;
  savedMealId: string | null;
  name: string | undefined;
  mealType: MealType | undefined;
  /** Null for a saved meal: it was checked when it was saved. */
  checked: CheckedMeal | null;
}

export const compact = (values: object) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null && value !== undefined));
export const toNutrients = (input: Partial<Record<HeadlineNutrient, number | null | undefined>>): NutrientValues =>
  Object.fromEntries(HEADLINE_KEYS.map((key) => [key, input[key] ?? null])) as NutrientValues;
export const localTime = (iso: string, utcOffsetSeconds: number) => new Date(Date.parse(iso) + utcOffsetSeconds * 1000).toISOString().slice(0, 16);
export const scale = (value: number, factor: number) => Number((value * factor).toPrecision(5));

export function userTime(ctx: ToolContext, text: string | undefined) {
  // "Now" is filed under the user's own clock and day, not UTC's.
  if (text === undefined) {
    const instant = new Date();
    return { instant, utcOffsetSeconds: zoneOffsetSeconds(instant, ctx.profile.timeZone) };
  }
  const parsed = parseUserTime(text, ctx.profile.timeZone);
  if (!parsed) throw new ToolError(`"${text}" is not a time I can read. Use local time like 2026-12-02T07:30, or a date like 2026-12-02.`);
  if (parsed.instant.getTime() > Date.now() + 5 * 60_000) throw new ToolError(`${text} is in the future. Call get_current_time to check today's date in the user's time zone.`);
  return parsed;
}

export function needNutritionConsent(ctx: ToolContext): void {
  if (ctx.consents.has("nutrition")) return;
  throw new ToolError("The user has not allowed Supabody to store \"Nutrition\" data, so nothing was saved. They can switch it on in Supabody under Settings → Privacy and data.");
}

/** Runs a rule check and hands its refusal to the assistant as it is written. */
export function rules<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof NutritionRuleError) throw new ToolError(error.message);
    throw error;
  }
}

const MASS: Record<string, number> = { g: 1, gram: 1, grams: 1, kg: 1000, oz: 28.3495, lb: 453.592 };
const VOLUME: Record<string, number> = { ml: 1, l: 1000, dl: 100, cl: 10 };

/** How many times the food's stated amount (e.g. 100 g) the eaten quantity is. */
export function portionFactor(food: Pick<FoodFacts, "source" | "name" | "basisQuantity" | "basisUnit" | "servingQuantity">, quantity: number, unit: string): number {
  const asked = unit.trim().toLowerCase();
  const basis = food.basisUnit.trim().toLowerCase();
  if (asked === basis) return quantity / food.basisQuantity;
  if (basis in MASS && asked in MASS) return (quantity * MASS[asked]!) / (food.basisQuantity * MASS[basis]!);
  if (basis in VOLUME && asked in VOLUME) return (quantity * VOLUME[asked]!) / (food.basisQuantity * VOLUME[basis]!);
  if (asked === "serving" || asked === "servings") {
    if (food.source === "user_food") return quantity;
    if (food.servingQuantity) return (quantity * food.servingQuantity) / food.basisQuantity;
    throw new ToolError(`"${food.name}" has no known serving size. Give the quantity in ${basis} instead.`);
  }
  const alternatives = basis in MASS ? "g, kg, oz or lb" : basis in VOLUME ? "ml, dl or l" : basis;
  throw new ToolError(
    `"${food.name}" has figures per ${food.basisQuantity} ${food.basisUnit}, so a quantity in "${unit}" cannot be converted. Give the quantity in ${alternatives}${food.servingQuantity || food.source === "user_food" ? " or serving" : ""}, or estimate the weight.`,
  );
}

export function userFoodFacts(food: UserFood): FoodFacts {
  return {
    source: "user_food", id: food.id, name: food.name, brand: food.brand, barcode: food.barcode, basisQuantity: food.servingQuantity, basisUnit: food.servingUnit,
    servingQuantity: food.servingQuantity, servingSize: null, nutrients: food.nutrients, otherNutrients: food.otherNutrients,
  };
}

/** An item with its amount and every figure multiplied; where the figures came from does not change. */
export function scaleItem<T extends SavedMealItem>(item: T, factor: number): T {
  return {
    ...item,
    quantity: item.quantity === null ? null : scale(item.quantity, factor),
    nutrients: Object.fromEntries(HEADLINE_KEYS.map((key) => [key, item.nutrients[key] === null ? null : scale(item.nutrients[key], factor)])) as NutrientValues,
    otherNutrients: Object.fromEntries(Object.entries(item.otherNutrients).map(([code, amount]) => [code, scale(amount!, factor)])),
  };
}

/**
 * The items one logging of a saved meal holds: everything times `servings`, then single
 * items set to an amount of their own (in the item's saved unit) or left out.
 */
export function portionSavedMeal(
  saved: { name: string; itemised: boolean; items: SavedMealItem[] },
  servings: number,
  amounts: Array<{ item: ItemRef; quantity: number }>,
  leaveOut: ItemRef[],
): SavedMealItem[] {
  const { items } = saved;
  const listing = () => items.map((item, index) => `${index + 1}. ${item.name}`).join(", ");
  if ((amounts.length || leaveOut.length) && !saved.itemised) {
    throw new ToolError(`"${saved.name}" was saved as totals only, so it has no items to change. Use servings to scale it, or log the meal with items instead.`);
  }
  const find = (ref: ItemRef): number => {
    if (typeof ref === "number") {
      if (ref > items.length) throw new ToolError(`"${saved.name}" has ${items.length} items (${listing()}); there is no item ${ref}.`);
      return ref - 1;
    }
    const wanted = ref.trim().toLowerCase();
    const found = items.flatMap((item, index) => (item.name.trim().toLowerCase() === wanted ? [index] : []));
    if (found.length === 0) throw new ToolError(`"${saved.name}" has no item named "${ref}". Its items are: ${listing()}. Use one of these names exactly, or the number.`);
    if (found.length > 1) throw new ToolError(`"${saved.name}" has ${found.length} items named "${ref}". Refer to the one you mean by its number: ${listing()}.`);
    return found[0]!;
  };
  const dropped = new Set<number>();
  for (const ref of leaveOut) {
    const index = find(ref);
    if (dropped.has(index)) throw new ToolError(`"${items[index]!.name}" is listed twice in leaveOut. List each item once.`);
    dropped.add(index);
  }
  const set = new Map<number, number>();
  for (const amount of amounts) {
    const index = find(amount.item);
    if (set.has(index)) throw new ToolError(`"${items[index]!.name}" is listed twice in itemAmounts. Give each item one amount.`);
    if (dropped.has(index)) throw new ToolError(`"${items[index]!.name}" is in both itemAmounts and leaveOut. Either give it an amount or leave it out.`);
    if (!items[index]!.quantity) {
      throw new ToolError(`"${items[index]!.name}" was saved without an amount, so it cannot be set to one. Use servings for the whole meal, or leave it out and log it separately.`);
    }
    set.set(index, amount.quantity);
  }
  if (dropped.size === items.length) throw new ToolError("leaveOut names every item of the saved meal, so nothing would be logged. Keep at least one item.");
  return items.flatMap((item, index) => {
    if (dropped.has(index)) return [];
    const labelled = { ...item, nutrientSources: labelsFromSavedMeal(item) };
    const amount = set.get(index);
    return [amount === undefined ? scaleItem(labelled, servings) : { ...scaleItem(labelled, amount / item.quantity!), quantity: amount }];
  });
}

export const toRecord = (meal: Meal): MealRecord => ({
  id: meal.id, name: meal.name, at: meal.at, utcOffsetSeconds: meal.utcOffsetSeconds, timeZone: meal.timeZone, mealType: meal.mealType, note: meal.note, itemised: meal.itemised,
  savedMealId: meal.savedMealId, items: meal.items,
});

export type NutritionKit = ReturnType<typeof createNutritionKit>;

/** The helpers that depend on who is asking: their foods, and whether they track alcohol. */
export function createNutritionKit(ctx: ToolContext, foods: FoodLookup) {
  const { db, userId } = ctx;
  const alcohol = ctx.profile.alcoholTracking;
  /** Nutrients left out of everything shown. Alcohol stays stored while tracking is off. */
  const hidden: ReadonlySet<HeadlineNutrient> = new Set(alcohol ? [] : (["alcoholG"] as const));

  const shown = (nutrients: Partial<NutrientValues>) => compact(Object.fromEntries(Object.entries(nutrients).filter(([key]) => !hidden.has(key as HeadlineNutrient))));

  function presentTotals(sum: NutrientTotals) {
    const incomplete = sum.incomplete.filter((key) => !hidden.has(key));
    const grams = alcohol ? sum.totals.alcoholG : null;
    return {
      totals: shown(sum.totals),
      ...(incomplete.length ? { incomplete } : {}),
      ...(grams ? { alcohol: `${alcoholDrinks(grams, ctx.profile.alcoholUnit)} ${ALCOHOL_UNIT_NAMES[ctx.profile.alcoholUnit]}` } : {}),
    };
  }

  function presentFood(food: FoodFacts, withOther: boolean) {
    return compact({
      source: food.source,
      id: food.id,
      name: food.name,
      brand: food.brand,
      barcode: food.barcode,
      kind: food.dataType,
      figuresPer: `${food.basisQuantity} ${food.basisUnit}`,
      serving: food.source === "user_food" ? null : food.servingQuantity ? `${food.servingQuantity} ${food.basisUnit}${food.servingSize ? ` (${food.servingSize})` : ""}` : food.servingSize,
      nutrients: shown(food.nutrients),
      addedSugarIsEstimated: food.addedSugarEstimated && food.nutrients.addedSugarG !== null ? true : null,
      otherNutrients: withOther && Object.keys(food.otherNutrients).length ? food.otherNutrients : null,
    });
  }

  function presentItem(item: SavedMealItem & { id?: string }, withSources: boolean) {
    return compact({
      id: item.id,
      name: item.name,
      quantity: item.quantity,
      unit: item.unit,
      food: item.foodSource && item.foodId ? { source: item.foodSource, id: item.foodId } : null,
      barcode: item.barcode,
      nutrients: shown(item.nutrients),
      sources: withSources ? compactSources(item.nutrientSources, hidden) : null,
      otherNutrients: Object.keys(item.otherNutrients).length ? item.otherNutrients : null,
    });
  }

  /** Items in full; each item's sources only when the meal as a whole has more than one. */
  function presentItems(items: Array<SavedMealItem & { id?: string }>) {
    const sources = compactSources(mealSources(items), hidden);
    return { sources, items: items.map((item) => presentItem(item, typeof sources !== "string" && items.length > 1)) };
  }

  /** compact: one line per meal. full: adds the note, the items and where the figures came from. */
  function presentMeal(meal: Meal, detail: "compact" | "full") {
    const head = { id: meal.id, date: meal.date, localTime: localTime(meal.at, meal.utcOffsetSeconds), mealType: meal.mealType };
    if (detail === "compact") return compact({ ...head, name: mealLabel(meal), ...presentTotals(meal), items: meal.itemised ? meal.items.length : null, hasNote: meal.note ? true : null });
    const { sources, items } = presentItems(meal.items);
    return compact({
      ...head,
      name: meal.name,
      note: meal.note,
      ...presentTotals(meal),
      sources,
      // A meal logged as totals only has no real items to show.
      items: meal.itemised ? items : null,
      totalsOnly: meal.itemised ? null : true,
    });
  }

  function presentLines(lines: GoalLine[]) {
    return Object.fromEntries(
      lines.map((line) => [line.key, compact({ kind: line.kind, goal: line.goal, actual: line.actual, status: line.status, countedActiveKcal: line.counted, remaining: line.remaining, over: line.over, actualIsIncomplete: line.incomplete ? true : null })]),
    );
  }

  async function foodFacts(ref: { source: (typeof FOOD_SOURCES)[number]; id: string }, detail = false): Promise<FoodFacts> {
    if (ref.source === "user_food") {
      const food = uuid.safeParse(ref.id).success ? await getUserFood(db, userId, ref.id) : null;
      if (!food) throw new ToolError("No custom food with that id. Call get_food_library to see the user's custom foods.");
      return userFoodFacts(food);
    }
    try {
      const food = detail ? await foods.detail(ref.source, ref.id, userId) : await foods.get(ref.source, ref.id, userId);
      if (food) return food;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      throw new ToolError("The food database cannot be reached right now. Try again in a minute, or give the nutrient figures yourself instead of a food reference.");
    }
    throw new ToolError(`No ${ref.source === "usda" ? "USDA" : "Open Food Facts"} food with id ${ref.id} is known here. Call search_foods first and use the source and id it returns.`);
  }

  /** Turns what the assistant sent into a stored item: figures given directly, or worked out from a food and a quantity. */
  async function resolveItem(input: ItemInput): Promise<SavedMealItem> {
    const stated: StatedSources = { source: input.source, sources: input.sources };
    if (!input.food) {
      if (!input.name) throw new ToolError("Each item needs a name, or a food from search_foods.");
      const nutrients = toNutrients(input);
      return {
        name: input.name, quantity: input.quantity ?? null, unit: input.unit ?? null, foodSource: null, foodId: null, barcode: input.barcode ?? null, nutrients, otherNutrients: input.otherNutrients ?? {},
        nutrientSources: labelGiven(nutrients, stated),
      };
    }
    const food = await foodFacts(input.food);
    if (input.quantity === undefined || input.unit === undefined) throw new ToolError(`Give quantity and unit for "${food.name}" (its figures are per ${food.basisQuantity} ${food.basisUnit}).`);
    const factor = portionFactor(food, input.quantity, input.unit);
    const nutrients = {} as NutrientValues;
    const nutrientSources: NutrientSources = {};
    for (const key of HEADLINE_KEYS) {
      const sent = input[key];
      const known = food.nutrients[key];
      if (sent !== undefined && sent !== null) {
        nutrients[key] = sent;
        nutrientSources[key] = stated.sources?.[key] ?? stated.source ?? "estimate";
      } else if (sent === undefined && known !== null) {
        nutrients[key] = scale(known, factor);
        // Open Food Facts works some added-sugar figures out from the ingredient list.
        nutrientSources[key] = key === "addedSugarG" && food.addedSugarEstimated ? "estimate" : food.source;
      } else {
        nutrients[key] = null;
      }
    }
    const otherNutrients: OtherNutrientValues = { ...Object.fromEntries(Object.entries(food.otherNutrients).map(([code, amount]) => [code, scale(amount!, factor)])), ...input.otherNutrients };
    const name = input.name ?? (food.brand ? `${food.name} (${food.brand})` : food.name);
    return { name, quantity: input.quantity, unit: input.unit, foodSource: food.source, foodId: food.id, barcode: input.barcode ?? food.barcode, nutrients, otherNutrients, nutrientSources };
  }

  async function resolveItems(inputs: ItemInput[]): Promise<SavedMealItem[]> {
    const items: SavedMealItem[] = [];
    for (const input of inputs) items.push(await resolveItem(input));
    return items;
  }

  function totalsItem(name: string | null | undefined, totals: TotalsInput): SavedMealItem {
    const nutrients = toNutrients(totals);
    return {
      name: name ?? "Meal", quantity: null, unit: null, foodSource: null, foodId: null, barcode: null, nutrients, otherNutrients: totals.otherNutrients ?? {},
      nutrientSources: labelGiven(nutrients, { source: totals.source, sources: totals.sources }),
    };
  }

  async function resolveMealContent(input: MealContentInput): Promise<ResolvedMeal> {
    const savedRef = input.savedMealId !== undefined || input.savedMealName !== undefined;
    if (input.savedMealId !== undefined && input.savedMealName !== undefined) throw new ToolError("Give savedMealId or savedMealName, not both.");
    if ([input.items !== undefined, input.totals !== undefined, savedRef].filter(Boolean).length !== 1) throw new ToolError("Give exactly one of items, totals, or a saved meal (savedMealId or savedMealName).");
    if (!savedRef && (input.servings !== undefined || input.itemAmounts !== undefined || input.leaveOut !== undefined)) {
      throw new ToolError("servings, itemAmounts and leaveOut only apply when logging or planning a saved meal. For other meals give each item's quantity directly.");
    }
    if (savedRef) {
      const all = await listSavedMeals(db, userId);
      const saved = input.savedMealId ? all.find((meal) => meal.id === input.savedMealId) : all.find((meal) => meal.name.trim().toLowerCase() === input.savedMealName!.trim().toLowerCase());
      if (!saved) {
        throw new ToolError(
          input.savedMealId
            ? "No saved meal with that id. Call get_food_library to see the user's saved meals."
            : `No saved meal is named "${input.savedMealName}". Call get_food_library (or search_meals) to find the exact name, or give the meal's items.`,
        );
      }
      // Checked when it was saved; leaving items out cannot break a rule.
      const items = portionSavedMeal(saved, input.servings ?? 1, input.itemAmounts ?? [], input.leaveOut ?? []);
      return { items, itemised: saved.itemised, savedMealId: saved.id, name: input.name ?? saved.name, mealType: input.mealType ?? saved.mealType ?? undefined, checked: null };
    }
    if (input.items) {
      const items = await resolveItems(input.items);
      return { items, itemised: true, savedMealId: null, name: input.name, mealType: input.mealType, checked: rules(() => checkMealItems(items, { itemised: true })) };
    }
    const items = [totalsItem(input.name, input.totals!)];
    return { items, itemised: false, savedMealId: null, name: input.name, mealType: input.mealType, checked: rules(() => checkMealItems(items, { itemised: false })) };
  }

  async function dayAfter(date: string) {
    const [day] = await getNutritionDays(db, userId, date, date);
    return day ? { date, meals: day.meals, ...presentTotals(day), ...(day.waterMl === null ? {} : { waterMl: day.waterMl }) } : { date, meals: 0, totals: {} };
  }

  /** What to tell the assistant after a save that went through: rule notes, figures still missing, hidden alcohol. */
  function afterSave(checked: CheckedMeal | null, items: SavedMealItem[]) {
    const notes = [...(checked?.notes ?? [])];
    if (!alcohol && items.some((item) => (item.nutrients.alcoholG ?? 0) > 0)) {
      notes.push("The alcohol figure was saved, but alcohol tracking is off for this user, so it is not shown anywhere. If the user wants to track alcohol, set_alcohol_tracking switches it on.");
    }
    return {
      ...(notes.length ? { notes } : {}),
      ...(checked?.notMeasured.length
        ? { notMeasured: checked.notMeasured, notMeasuredHint: "These have no figure, so this day is left out of their averages and goals. An estimate with update_meal keeps the day in (0 where the food has none)." }
        : {}),
    };
  }

  return { alcohol, hidden, shown, presentTotals, presentFood, presentItem, presentItems, presentMeal, presentLines, foodFacts, resolveItem, resolveItems, totalsItem, resolveMealContent, dayAfter, afterSave };
}
