import { ALCOHOL_UNIT_GRAMS, ALCOHOL_UNIT_NAMES, HEADLINE_KEYS, type NutrientValues } from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { garminDataIn } from "../../read/attribution.js";
import { setAlcoholSetting } from "../../ingest/nutrition.js";
import { addDays } from "../../ingest/time.js";
import { OFF_ATTRIBUTION, USDA_ATTRIBUTION } from "../../nutrition/foods.js";
import { getGoalProgress } from "../../read/nutrition-progress.js";
import { groupVariations, searchMeals, searchSavedMeals } from "../../read/nutrition-search.js";
import { type ToolContext, ToolError, audit, defineTool } from "../context.js";
import { ESTIMATE, type NutritionKit, compact, foodRef, localDate, portionFactor, scale } from "./nutrition-shared.js";

const VARIATIONS_SHOWN = 10;
const RECENT_SHOWN = 5;
const SAVED_SHOWN = 20;

/** The nutrition tools added after the first set: search of past meals, one food in detail, a day against the goals, and the alcohol setting. */
export function registerMoreNutritionTools(server: McpServer, ctx: ToolContext, kit: NutritionKit): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "search_meals",
    title: "Search past meals",
    description:
      "Finds what the user has eaten before by keyword, and their saved meals by name. Use it for \"the usual\", \"that pasta from last week\", or to see how often something is eaten. " +
      "A query matches a meal when all its words are in the meal's title, or in its note, or in the name of one of its items. Several queries are alternatives (\"porridge\", \"oatmeal\"). " +
      "Matches are grouped into variations by title, most frequent first, each with how often it was logged, when last, and typical (median) figures; lastMealId opens the newest one in list_meals, and save_meal can copy it. " +
      "Saved meals that match come first: log those with log_meal and savedMealId. " + ESTIMATE,
    access: "read",
    input: {
      queries: z.array(z.string().min(1).max(100)).min(1).max(5).describe("One to five searches of up to five words each, e.g. [\"porridge\", \"oatmeal\"]."),
      days: z.number().int().min(1).max(3650).optional().describe("How many days back to look (default 365)."),
      limit: z.number().int().min(1).max(100).optional().describe("Most meals to take into account, newest first (default 50)."),
    },
    run: async (input) => {
      const days = input.days ?? 365;
      const limit = input.limit ?? 50;
      const since = new Date(Date.parse(`${addDays(ctx.today, -days)}T00:00:00Z`));
      const [meals, saved] = await Promise.all([searchMeals(db, userId, input.queries, { since, limit }), searchSavedMeals(db, userId, input.queries)]);
      const variations = groupVariations(meals);
      return {
        savedMeals: saved.slice(0, SAVED_SHOWN).map((meal) => ({ id: meal.id, name: meal.name, perServing: kit.presentTotals(meal) })),
        ...(saved.length > SAVED_SHOWN ? { savedMealsFound: saved.length } : {}),
        mealsFound: meals.length,
        ...(meals.length === limit ? { mealsNote: `Only the newest ${limit} matching meals were looked at; counts may be higher. Raise limit (up to 100) or shorten days.` } : {}),
        variations: variations.slice(0, VARIATIONS_SHOWN).map((variation) => ({ ...variation, typical: kit.shown(variation.typical) })),
        ...(variations.length > VARIATIONS_SHOWN ? { variationsFound: variations.length } : {}),
        recent: meals.slice(0, RECENT_SHOWN).map((meal) => kit.presentMeal(meal, "compact")),
        ...(meals.length === 0 && saved.length === 0 ? { hint: `Nothing matched in the last ${days} days. Try fewer or other words (a search looks for the words as written), or a longer period with days.` } : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_food",
    title: "Get one food",
    openWorld: true,
    description:
      "Returns one food from search_foods with everything known about it: its figures per 100 g (or 100 ml), the portion sizes the database lists with their weight in grams (\"1 medium\", \"1 cup, sliced\"; mainly USDA foods), and, when you give an amount, the figures scaled to it. " +
      "Use it to turn \"a medium banana\" into grams before logging, or to answer what is in a food without logging anything. Give the amount as quantity and unit, or as quantity and one of the listed portions. " +
      "Only the food's id is sent to the database. " + ESTIMATE,
    access: "read",
    input: {
      food: foodRef,
      quantity: z.number().positive().max(100_000).optional().describe("Amount to scale the figures to. With portion: how many of that portion (default 1)."),
      unit: z.string().min(1).max(24).optional().describe("Unit of quantity: g, ml, oz, serving and so on."),
      portion: z.string().min(1).max(120).optional().describe("One of the portion labels this tool returned for the food, instead of unit."),
      includeOtherNutrients: z.boolean().optional().describe("Also return vitamins, minerals and other nutrients where known. Default false."),
    },
    run: async (input) => {
      if (input.unit !== undefined && input.portion !== undefined) throw new ToolError("Give unit or portion, not both.");
      if (input.unit !== undefined && input.quantity === undefined) throw new ToolError("Give quantity along with unit.");
      const food = await kit.foodFacts(input.food, true);
      const portions = food.portions ?? [];
      let amount: { quantity: number; unit: string; factor: number } | null = null;
      if (input.portion !== undefined) {
        const wanted = input.portion.trim().toLowerCase();
        const match = portions.find((portion) => portion.label.toLowerCase() === wanted);
        if (!match) {
          throw new ToolError(
            portions.length
              ? `"${food.name}" has no portion called "${input.portion}". Its portions are: ${portions.map((portion) => `"${portion.label}" (${portion.grams} g)`).join(", ")}. Use one of these, or give quantity and unit.`
              : `No portion sizes are listed for "${food.name}". Give quantity and unit (its figures are per ${food.basisQuantity} ${food.basisUnit}), estimating the weight if needed.`,
          );
        }
        const grams = scale(match.grams * (input.quantity ?? 1), 1);
        amount = { quantity: grams, unit: "g", factor: portionFactor(food, grams, "g") };
      } else if (input.quantity !== undefined && input.unit !== undefined) {
        amount = { quantity: input.quantity, unit: input.unit, factor: portionFactor(food, input.quantity, input.unit) };
      }
      const scaled = amount
        ? (Object.fromEntries(HEADLINE_KEYS.map((key) => [key, food.nutrients[key] === null ? null : scale(food.nutrients[key], amount.factor)])) as NutrientValues)
        : null;
      return {
        food: kit.presentFood(food, input.includeOtherNutrients ?? false),
        ...(portions.length ? { portions } : food.source === "usda" && food.portions === null ? { portionsNote: "Portion sizes could not be fetched right now; estimate the weight in grams." } : {}),
        ...(amount && scaled ? { scaled: { quantity: amount.quantity, unit: amount.unit, nutrients: kit.shown(scaled) } } : {}),
        ...(food.source === "user_food" ? {} : { dataCredit: food.source === "usda" ? USDA_ATTRIBUTION : OFF_ATTRIBUTION }),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_goal_progress",
    title: "Get goal progress for a day",
    description:
      "Judges one local day (default today) against the nutrition goals that applied on it. Targets (protein, carbohydrate, fat, fibre, water) are \"reached\" or \"to_go\" with what remains. " +
      "The energy budget and the limits (sugar, added sugar, saturated fat, sodium, caffeine) are \"under\", \"near\" (the last tenth of a limit, the last twentieth of the energy budget) or \"over\" with by how much; a limit is not an allowance, so nothing \"remains\" on it. " +
      "\"not_recorded\" means the day has no figure for that nutrient, and \"unknown\" means only some items have one, so the total cannot be judged: neither means zero. " +
      "Energy burned in exercise that counts against intake (\"activeEnergy\", see get_active_energy) is taken off before the energy budget is judged; the budget itself never changes. " +
      "Also returns the user's latest body weight (from any source) against their target weight. " + ESTIMATE,
    access: "read",
    widget: { key: "goal-progress" },
    input: { date: localDate.optional().describe("Local date (YYYY-MM-DD). Defaults to today in the user's time zone.") },
    run: async (input) => {
      const date = input.date ?? ctx.today;
      if (date > ctx.today) throw new ToolError(`${date} is in the future; today is ${ctx.today} for the user.`);
      const progress = await getGoalProgress(db, userId, date, { alcohol: kit.alcohol });
      const weight = progress.weight;
      const garminData =
        (progress.activeEnergy ? await garminDataIn(db, userId, ["active_energy"], date, date) : false) ||
        (weight?.measuredOn ? await garminDataIn(db, userId, ["weight"], weight.measuredOn, weight.measuredOn) : false);
      return {
        date,
        ...(garminData ? { garminData } : {}),
        meals: progress.meals,
        ...(progress.goals ? { goalsFrom: progress.goals.effectiveFrom, progress: kit.presentLines(progress.lines) } : { progress: null, note: "No nutrition goals applied on this day. set_nutrition_goals records the ones the user chooses." }),
        ...(progress.activeEnergy ? { activeEnergy: progress.activeEnergy, ...(progress.netEnergyKcal === null ? {} : { netEnergyKcal: progress.netEnergyKcal }) } : {}),
        ...(weight ? { weight: compact({ latestKg: weight.latestKg, measuredOn: weight.measuredOn, targetKg: weight.targetKg, targetMinusLatestKg: weight.differenceKg }) } : {}),
        ...(weight && weight.targetKg !== null && weight.latestKg === null ? { weightNote: "No body weight is recorded. log_measurement records one." } : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "set_alcohol_tracking",
    title: "Switch alcohol tracking on or off",
    description:
      "Alcohol tracking is off unless the user asks for it. While it is on, alcoholG on meals is shown in listings, summaries and goals, counted in US standard drinks (14 g of pure alcohol) or UK units (10 ml, about 8 g). " +
      "Switching it off hides those figures everywhere; nothing is deleted, and they return when it is switched on again. Change it only when the user asks. They can also change it themselves in Supabody under Settings → Profile. The change can be reversed with undo_change.",
    access: "write",
    input: {
      enabled: z.boolean().describe("true to track alcohol, false to hide it."),
      unit: z.enum(["us", "uk"]).optional().describe("How drinks are counted: us (standard drinks) or uk (units). Leave out to keep the user's current choice."),
    },
    run: async (input) => {
      const before = { alcoholTracking: ctx.profile.alcoholTracking, alcoholUnit: ctx.profile.alcoholUnit };
      const after = { alcoholTracking: input.enabled, alcoholUnit: input.unit ?? before.alcoholUnit };
      if (before.alcoholTracking === after.alcoholTracking && before.alcoholUnit === after.alcoholUnit) {
        return { saved: false, ...after, note: `Alcohol tracking was already ${after.alcoholTracking ? "on" : "off"} with this unit; nothing changed.` };
      }
      await setAlcoholSetting(db, userId, after);
      const changeId = await audit(ctx, { tool: "set_alcohol_tracking", entityType: "alcohol_setting", entityId: userId, action: "update", before, after });
      return {
        saved: true,
        changeId,
        ...after,
        note: after.alcoholTracking
          ? `Alcohol is now shown, counted in ${ALCOHOL_UNIT_NAMES[after.alcoholUnit]} (${ALCOHOL_UNIT_GRAMS[after.alcoholUnit]} g of pure alcohol each). Give alcoholG on alcoholic drinks in log_meal.`
          : "Alcohol figures are now hidden everywhere. Nothing was deleted; they return if tracking is switched on again.",
      };
    },
  });
}
