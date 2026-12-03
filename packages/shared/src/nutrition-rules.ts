import type { HeadlineNutrient, NutritionGoalKey } from "./nutrition.js";

/**
 * Rules of the nutrition data that the server, the web app and later the widgets
 * share: where a figure came from, which nutrients must be complete, alcohol
 * units, and how a day is judged against goals. Pure: no I/O.
 */

// ---------- where a figure came from ----------

/**
 * label: read off the pack's nutrition label. open_food_facts: the barcode database.
 * usda: the generic food database. user_food: a food the user defined. user: a number
 * the user stated. estimate: the assistant's estimate. saved_meal: copied from a saved
 * meal that carried no source of its own. import_<app>: taken over from another app's
 * food diary as that app exported it (see IMPORT_APPS).
 */
export const NUTRIENT_SOURCES = [
  "label", "open_food_facts", "usda", "user_food", "user", "estimate", "saved_meal",
  "import_myfitnesspal", "import_cronometer", "import_loseit", "import_macrofactor", "import_fatsecret", "import_nutritionix", "import_dynadash", "import_other",
] as const;
export type NutrientSource = (typeof NUTRIENT_SOURCES)[number];
/** The sources an assistant may state itself. Database sources are set only by the server, from a food reference. */
export const STATED_SOURCES = ["label", "user", "estimate"] as const;
export type StatedSource = (typeof STATED_SOURCES)[number];
/** The source of each nutrient value of one item. A nutrient with no value has no entry; no entry on a value = not recorded. */
export type NutrientSources = Partial<Record<HeadlineNutrient, NutrientSource>>;

export const NUTRIENT_SOURCE_LABELS: Record<NutrientSource, string> = {
  label: "nutrition label",
  open_food_facts: "Open Food Facts",
  usda: "USDA FoodData Central",
  user_food: "your own food",
  user: "your figures",
  estimate: "estimate",
  saved_meal: "saved meal",
  import_myfitnesspal: "imported from MyFitnessPal",
  import_cronometer: "imported from Cronometer",
  import_loseit: "imported from Lose It!",
  import_macrofactor: "imported from MacroFactor",
  import_fatsecret: "imported from FatSecret",
  import_nutritionix: "imported from Nutritionix",
  import_dynadash: "imported from a Dynadash export",
  import_other: "imported from another app",
};

/** Apps a food diary can be imported from. "dynadash" is Dynadash's own export; "other" is any other file. */
export const IMPORT_APPS = ["myfitnesspal", "cronometer", "loseit", "macrofactor", "fatsecret", "nutritionix", "dynadash", "other"] as const;
export type ImportApp = (typeof IMPORT_APPS)[number];
export const IMPORT_APP_NAMES: Record<ImportApp, string> = {
  myfitnesspal: "MyFitnessPal", cronometer: "Cronometer", loseit: "Lose It!", macrofactor: "MacroFactor", fatsecret: "FatSecret", nutritionix: "Nutritionix", dynadash: "Dynadash", other: "another app",
};
/** The source that marks a figure as taken over from the given app's diary. */
export const importSource = (app: ImportApp): NutrientSource => `import_${app}`;

/** A meal's label for one nutrient, worked out from its items: one source, or shares in whole percent that add up to 100. */
export type MealNutrientSource = NutrientSource | { mixed: Array<{ source: NutrientSource; share: number }> };
export type MealNutrientSources = Partial<Record<HeadlineNutrient, MealNutrientSource>>;

/**
 * Rolls item labels up to the meal. Items without a value for a nutrient are left out;
 * the others are weighted by their value. If any item that carries the nutrient has no
 * label, the meal has none for it either: its share could not be named.
 */
export function mealNutrientSources(
  items: Array<{ nutrients: Record<HeadlineNutrient, number | null>; nutrientSources?: NutrientSources | null | undefined }>,
  keys: readonly HeadlineNutrient[],
): MealNutrientSources {
  const result: MealNutrientSources = {};
  for (const key of keys) {
    const carriers = items.filter((item) => item.nutrients[key] !== null);
    if (carriers.length === 0) continue;
    const labels = carriers.map((item) => item.nutrientSources?.[key]);
    if (labels.some((label) => label === undefined)) continue;
    const weights = new Map<NutrientSource, number>();
    carriers.forEach((item, index) => weights.set(labels[index]!, (weights.get(labels[index]!) ?? 0) + Math.abs(item.nutrients[key]!)));
    if (weights.size === 1) {
      result[key] = labels[0]!;
      continue;
    }
    let total = [...weights.values()].reduce((sum, weight) => sum + weight, 0);
    if (total === 0) {
      // Every value is zero: count the items equally.
      weights.clear();
      for (const label of labels) weights.set(label!, (weights.get(label!) ?? 0) + 1);
      total = labels.length;
    }
    // Largest-remainder rounding, so the shares add up to exactly 100.
    const parts = [...weights].map(([source, weight]) => ({ source, exact: (weight / total) * 100, share: Math.floor((weight / total) * 100) }));
    let left = 100 - parts.reduce((sum, part) => sum + part.share, 0);
    for (const part of [...parts].sort((a, b) => b.exact - Math.floor(b.exact) - (a.exact - Math.floor(a.exact)))) {
      if (left <= 0) break;
      part.share += 1;
      left -= 1;
    }
    const shares = parts.filter((part) => part.share > 0).sort((a, b) => b.share - a.share).map(({ source, share }) => ({ source, share }));
    // A source that only contributes zeros (or rounds to nothing) does not make the figure mixed.
    result[key] = shares.length === 1 ? shares[0]!.source : { mixed: shares };
  }
  return result;
}

// ---------- completeness ----------

/** Every item of a meal carries these. */
export const REQUIRED_ITEM_NUTRIENTS = ["energyKcal", "proteinG", "carbsG", "fatG"] as const satisfies readonly HeadlineNutrient[];
/**
 * Either every item of a meal carries these or none does: a total over only some
 * items would read as a real, too-low figure against a daily limit.
 */
export const ALL_OR_NONE_NUTRIENTS = ["saturatedFatG", "sodiumMg", "fibreG", "sugarG", "addedSugarG"] as const satisfies readonly HeadlineNutrient[];
/**
 * Nutrients most foods simply do not have. They are given only on the items that
 * contain them, and a total is the sum over those items; it is not marked incomplete.
 */
export const SPARSE_NUTRIENTS = ["transFatG", "caffeineMg", "alcoholG"] as const satisfies readonly HeadlineNutrient[];
export const isSparseNutrient = (key: HeadlineNutrient): boolean => (SPARSE_NUTRIENTS as readonly string[]).includes(key);

// ---------- alcohol ----------

export type AlcoholUnit = "us" | "uk";
/** Density of ethanol at 20 °C in g/ml (CRC Handbook of Chemistry and Physics). */
export const ETHANOL_G_PER_ML = 0.789;
/** One US standard drink is 14 g of pure alcohol (NIAAA). One UK unit is 10 ml of pure alcohol (NHS), about 7.9 g. */
export const ALCOHOL_UNIT_GRAMS: Record<AlcoholUnit, number> = { us: 14, uk: 7.893 };
export const ALCOHOL_UNIT_NAMES: Record<AlcoholUnit, string> = { us: "US standard drinks", uk: "UK units" };
/** Grams of pure alcohol in a drink: volume × strength (percent by volume) × density. */
export const alcoholGrams = (volumeMl: number, abvPercent: number): number => Number((volumeMl * (abvPercent / 100) * ETHANOL_G_PER_ML).toFixed(2));
export const alcoholDrinks = (grams: number, unit: AlcoholUnit): number => Number((grams / ALCOHOL_UNIT_GRAMS[unit]).toFixed(1));

// ---------- goals ----------

/** budget: energy (over is flagged, under is what is left). target: a minimum to reach. limit: a maximum to stay under. */
export type GoalKind = "budget" | "target" | "limit";
export type DailyGoalKey = Exclude<NutritionGoalKey, "targetWeightKg">;
export interface DailyGoal {
  key: DailyGoalKey;
  kind: GoalKind;
  unit: "kcal" | "g" | "mg" | "ml";
  label: string;
}
export const DAILY_GOALS: readonly DailyGoal[] = [
  { key: "energyKcal", kind: "budget", unit: "kcal", label: "Energy" },
  { key: "proteinG", kind: "target", unit: "g", label: "Protein" },
  { key: "carbsG", kind: "target", unit: "g", label: "Carbohydrate" },
  { key: "fatG", kind: "target", unit: "g", label: "Fat" },
  { key: "fibreG", kind: "target", unit: "g", label: "Fibre" },
  { key: "sugarG", kind: "limit", unit: "g", label: "Sugar" },
  { key: "addedSugarG", kind: "limit", unit: "g", label: "Added sugar" },
  { key: "saturatedFatG", kind: "limit", unit: "g", label: "Saturated fat" },
  { key: "sodiumMg", kind: "limit", unit: "mg", label: "Sodium" },
  { key: "caffeineMg", kind: "limit", unit: "mg", label: "Caffeine" },
  { key: "alcoholG", kind: "limit", unit: "g", label: "Alcohol" },
  { key: "waterMl", kind: "target", unit: "ml", label: "Water" },
];
export const LIMIT_GOAL_KEYS: readonly DailyGoalKey[] = DAILY_GOALS.filter((goal) => goal.kind === "limit").map((goal) => goal.key);

/**
 * reached / to_go: a target. under / near / over: a limit or the energy budget (near =
 * the last 10% of a limit, the last 5% of the energy budget). not_recorded: a goal is
 * set but the day has no figure. unknown: a limit whose total is known to undercount
 * and is not over yet, so nothing can be said.
 */
export type GoalStatus = "reached" | "to_go" | "under" | "near" | "over" | "not_recorded" | "unknown";

export interface GoalLine {
  key: DailyGoalKey;
  kind: GoalKind;
  unit: "kcal" | "g" | "mg" | "ml";
  goal: number;
  /** Null = not recorded that day. */
  actual: number | null;
  /** True when some items lack the figure: actual is a lower bound. */
  incomplete: boolean;
  status: GoalStatus;
  /** Targets and the energy budget: how much is still to go. Never given for a limit, which is not an allowance. */
  remaining?: number;
  /** How far past a limit or the energy budget. */
  over?: number;
  /**
   * Energy only: kilocalories of exercise counted against intake that day. `actual` stays
   * what was eaten; status, remaining and over are judged on actual − counted. The goal
   * itself never changes.
   */
  counted?: number;
}

/** Within this much a target counts as reached and a limit as not crossed. */
const tolerance = (unit: string) => (unit === "g" ? 0.05 : unit === "ml" ? 5 : 0.5);
const one = (value: number) => Number(value.toFixed(1));

/** Judges one figure of a day against its goal. A target of 0 is no target; a limit of 0 is a real limit. */
export function judgeGoal(goal: DailyGoal, target: number | null | undefined, actual: number | null, incomplete: boolean): GoalLine | null {
  if (target === null || target === undefined || !Number.isFinite(target) || target < 0 || (goal.kind !== "limit" && target === 0)) return null;
  const base = { key: goal.key, kind: goal.kind, unit: goal.unit, goal: target, actual, incomplete };
  if (actual === null) return { ...base, status: "not_recorded" };
  const eps = tolerance(goal.unit);
  if (goal.kind === "target") {
    return actual >= target - eps ? { ...base, status: "reached" } : { ...base, status: "to_go", remaining: one(target - actual) };
  }
  if (actual > target + eps) return { ...base, status: "over", over: one(actual - target) };
  // A lower bound that is still under a limit says nothing about the real total.
  if (incomplete) return { ...base, status: "unknown" };
  const near = target > 0 && target - actual < (goal.kind === "budget" ? 0.05 : 0.1) * target;
  return { ...base, status: near ? "near" : "under", ...(goal.kind === "budget" ? { remaining: one(Math.max(target - actual, 0)) } : {}) };
}
