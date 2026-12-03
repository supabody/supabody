/**
 * The nutrient vocabulary. Headline nutrients are typed columns wherever food is
 * stored; the long tail lives in a nutrient table (or a JSON map on foods) keyed
 * by the codes below, each in one fixed unit.
 *
 * Everywhere: null or absent means "not measured", zero means none.
 */
export const HEADLINE_NUTRIENTS = [
  { key: "energyKcal", label: "Energy", unit: "kcal" },
  { key: "proteinG", label: "Protein", unit: "g" },
  { key: "carbsG", label: "Carbohydrate", unit: "g" },
  { key: "fatG", label: "Fat", unit: "g" },
  { key: "fibreG", label: "Fibre", unit: "g" },
  { key: "sugarG", label: "Sugar", unit: "g" },
  { key: "addedSugarG", label: "Added sugar", unit: "g" },
  { key: "saturatedFatG", label: "Saturated fat", unit: "g" },
  { key: "transFatG", label: "Trans fat", unit: "g" },
  { key: "sodiumMg", label: "Sodium", unit: "mg" },
  { key: "caffeineMg", label: "Caffeine", unit: "mg" },
  { key: "alcoholG", label: "Alcohol", unit: "g" },
] as const;

export type HeadlineNutrient = (typeof HEADLINE_NUTRIENTS)[number]["key"];
export const HEADLINE_KEYS = HEADLINE_NUTRIENTS.map((nutrient) => nutrient.key) as [HeadlineNutrient, ...HeadlineNutrient[]];
/** One value per headline nutrient; null = not measured. */
export type NutrientValues = Record<HeadlineNutrient, number | null>;

/** The long tail. Codes are permanent; units follow labelling practice (µg where amounts are that small). */
export const OTHER_NUTRIENTS = [
  { code: "monounsaturated_fat", label: "Monounsaturated fat", unit: "g" },
  { code: "polyunsaturated_fat", label: "Polyunsaturated fat", unit: "g" },
  { code: "omega_3", label: "Omega-3 fatty acids", unit: "g" },
  { code: "cholesterol", label: "Cholesterol", unit: "mg" },
  { code: "starch", label: "Starch", unit: "g" },
  { code: "potassium", label: "Potassium", unit: "mg" },
  { code: "calcium", label: "Calcium", unit: "mg" },
  { code: "iron", label: "Iron", unit: "mg" },
  { code: "magnesium", label: "Magnesium", unit: "mg" },
  { code: "phosphorus", label: "Phosphorus", unit: "mg" },
  { code: "zinc", label: "Zinc", unit: "mg" },
  { code: "copper", label: "Copper", unit: "mg" },
  { code: "manganese", label: "Manganese", unit: "mg" },
  { code: "selenium", label: "Selenium", unit: "µg" },
  { code: "iodine", label: "Iodine", unit: "µg" },
  { code: "vitamin_a", label: "Vitamin A (RAE)", unit: "µg" },
  { code: "vitamin_c", label: "Vitamin C", unit: "mg" },
  { code: "vitamin_d", label: "Vitamin D", unit: "µg" },
  { code: "vitamin_e", label: "Vitamin E", unit: "mg" },
  { code: "vitamin_k", label: "Vitamin K", unit: "µg" },
  { code: "thiamin", label: "Thiamin (B1)", unit: "mg" },
  { code: "riboflavin", label: "Riboflavin (B2)", unit: "mg" },
  { code: "niacin", label: "Niacin (B3)", unit: "mg" },
  { code: "vitamin_b6", label: "Vitamin B6", unit: "mg" },
  { code: "folate", label: "Folate", unit: "µg" },
  { code: "vitamin_b12", label: "Vitamin B12", unit: "µg" },
] as const;

export type OtherNutrientCode = (typeof OTHER_NUTRIENTS)[number]["code"];
export const OTHER_NUTRIENT_CODES = OTHER_NUTRIENTS.map((nutrient) => nutrient.code) as [OtherNutrientCode, ...OtherNutrientCode[]];
/** Long-tail amounts by code, each in that nutrient's unit. Absent = not measured. */
export type OtherNutrientValues = Partial<Record<OtherNutrientCode, number>>;

const OTHER_BY_CODE = new Map<string, (typeof OTHER_NUTRIENTS)[number]>(OTHER_NUTRIENTS.map((nutrient) => [nutrient.code, nutrient]));
export const otherNutrient = (code: string) => OTHER_BY_CODE.get(code);

/**
 * A meal's place in the user's own day, as the user names it, in the order of a day.
 * Nothing maps a clock time to a type: the same hour is a different meal in different places.
 */
export const MEAL_TYPES = ["breakfast", "second_breakfast", "lunch", "afternoon_snack", "dinner", "supper", "pre_workout", "post_workout", "snack", "drink", "other"] as const;
export type MealType = (typeof MEAL_TYPES)[number];

/**
 * Goals a user can set. Null = none set. The first six are daily targets to reach, the
 * next six daily limits to stay under (0 is a real limit: none at all); targetWeightKg
 * is a standing value. nutrition-rules.ts says how each is judged.
 */
export const NUTRITION_GOAL_KEYS = [
  "energyKcal", "proteinG", "carbsG", "fatG", "fibreG", "waterMl", "sugarG", "addedSugarG", "saturatedFatG", "alcoholG", "caffeineMg", "sodiumMg", "targetWeightKg",
] as const;
export type NutritionGoalKey = (typeof NUTRITION_GOAL_KEYS)[number];
export type NutritionGoalValues = Record<NutritionGoalKey, number | null>;
