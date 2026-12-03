import { HEADLINE_KEYS, type HeadlineNutrient, MEAL_TYPES, NUTRITION_GOAL_KEYS, type NutritionGoalValues } from "@supabody/shared";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { mealDayGoals } from "../widgets.js";
import type { SavedMealItem, auditLog } from "../../db/schema/index.js";
import {
  type AlcoholSetting, DuplicateEntryError, type MealRecord, createMeal, createWater, deleteNutritionGoals, deleteSavedMeal, deleteUserFood, findEntryByKey, putSavedMeal, putUserFood, replaceMeal,
  setAlcoholSetting, setNutritionEventDeleted, setNutritionGoals,
} from "../../ingest/nutrition.js";
import { addDays } from "../../ingest/time.js";
import { type FoodLookup, OFF_ATTRIBUTION, USDA_ATTRIBUTION } from "../../nutrition/foods.js";
import { type CheckedMeal, MAX_ITEMS_PER_MEAL, MAX_SAVED_MEALS, MAX_SERVINGS, checkMealItems, relabel } from "../../nutrition/meal-rules.js";
import {
  type Meal, findUserFoodByBarcode, getGoalHistory, getMeal, getNutritionDays, getOtherNutrientTotals, getSavedMeal, getUserFood, getWater, goalsOn, listMeals, listSavedMeals, listUserFoods,
  listWater, sumNutrients,
} from "../../read/nutrition.js";
import { countedActiveEnergy } from "../../read/body.js";
import { averageNutrients, judgeDay } from "../../read/nutrition-progress.js";
import { queryTokens } from "../../read/nutrition-search.js";
import { type ToolContext, ToolError, audit, dateRange, defineTool } from "../context.js";
import { registerMoreNutritionTools } from "./nutrition-more.js";
import {
  ESTIMATE, barcode, compact, createNutritionKit, idempotencyKey, itemRef, itemsInput, localDate, localTime, needNutritionConsent, nutrientShape, otherNutrientsInput, portionSavedMeal, rules,
  scaleItem, toNutrients, toRecord, totalsInput, userFoodFacts, userTime, uuid, when,
} from "./nutrition-shared.js";

export { portionFactor } from "./nutrition-shared.js";

/** About how many characters of JSON one list_meals result may hold before it stops at a day boundary. */
const LIST_BUDGET_CHARS = 40_000;

const GOAL_HELP =
  "Targets to reach: energyKcal (a daily budget), proteinG, carbsG, fatG, fibreG, waterMl. Limits to stay under: sugarG, addedSugarG, saturatedFatG, sodiumMg, caffeineMg, alcoholG. targetWeightKg is a body-weight goal.";

export function registerNutritionTools(server: McpServer, ctx: ToolContext, foods: FoodLookup): void {
  const { db, userId } = ctx;
  const kit = createNutritionKit(ctx, foods);
  const { presentTotals, presentFood, presentItems, presentMeal, presentLines, resolveItems, totalsItem, dayAfter, afterSave } = kit;

  async function ownedMeal(id: string): Promise<Meal> {
    const meal = await getMeal(db, userId, id);
    if (!meal) throw new ToolError("No meal with that id. Use list_meals to find valid ids.");
    return meal;
  }

  const shownGoals = (goals: Partial<NutritionGoalValues> & { effectiveFrom?: string }) => compact(kit.alcohol ? goals : { ...goals, alcoholG: null });

  // ---------- reads ----------

  defineTool(server, ctx, z, {
    name: "search_foods",
    title: "Search foods",
    openWorld: true,
    description:
      "Finds foods and their nutrient figures: by name (\"query\") or by the barcode on a pack (\"barcode\"). Searches the user's own custom foods, Open Food Facts (packaged products) and, when this server has a key for it, USDA FoodData Central (generic foods). " +
      "Each result says what amount its figures are for (usually 100 g or 100 ml). To log one, pass its source and id as \"food\" in log_meal with the quantity eaten; Supabody does the arithmetic. get_food gives one food's listed portion sizes (\"1 medium\", \"1 cup\") in grams. " +
      "A food without sugar or added-sugar figures needs yours when you log it. Only the search text or barcode is sent to those databases, never anything about the user. Database entries can be wrong or out of date: treat the figures as estimates.",
    access: "read",
    input: {
      query: z.string().min(2).max(100).optional().describe("Food name, e.g. \"greek yoghurt\" or \"banana raw\". Give this or barcode."),
      barcode: barcode.optional().describe("Barcode digits (EAN or UPC). Give this or query."),
      limit: z.number().int().min(1).max(20).optional().describe("Maximum results per database (default 5)."),
      includeOtherNutrients: z.boolean().optional().describe("Also return vitamins, minerals and other nutrients where known (larger). Default false."),
    },
    run: async (input) => {
      if ((input.query === undefined) === (input.barcode === undefined)) throw new ToolError("Give either query or barcode, not both.");
      const own = input.barcode ? [await findUserFoodByBarcode(db, userId, input.barcode)].flatMap((food) => food ?? []) : await listUserFoods(db, userId, input.query);
      const found = input.barcode ? (own.length ? { foods: [], unavailable: [] } : await foods.barcode(input.barcode, userId)) : await foods.search(input.query!, input.limit ?? 5, userId);
      const results = [...own.slice(0, input.limit ?? 5).map(userFoodFacts), ...found.foods];
      const sources = new Set(results.map((food) => food.source));
      return {
        foods: results.map((food) => presentFood(food, input.includeOtherNutrients ?? false)),
        ...(found.unavailable.length ? { unavailable: found.unavailable } : {}),
        ...(results.length === 0
          ? { hint: input.barcode ? "No product with this barcode was found. Ask the user for the figures on the label, or search by name." : "Nothing found. Try a simpler or more common name, or estimate the figures yourself." }
          : {}),
        databasesAsked: foods.sources,
        ...(sources.has("open_food_facts") || sources.has("usda")
          ? { dataCredit: [...(sources.has("open_food_facts") ? [OFF_ATTRIBUTION] : []), ...(sources.has("usda") ? [USDA_ATTRIBUTION] : [])] }
          : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "list_meals",
    title: "List meals",
    description:
      "Lists what the user ate and drank on one day or over a range of local dates, earliest first, plus water entries. Defaults to today. " +
      "detail \"compact\" (the default) gives one line per meal: time, type, title and nutrient totals. detail \"full\" adds each meal's note, its items with ids and figures, and where the figures came from (\"sources\"); use it before update_meal, or pass \"id\" to see one meal in full. " +
      "A nutrient that is absent was not recorded (not zero). \"incomplete\" names nutrients that only some items have, so their total is a lower bound. A long range is cut at a day boundary; the result then says where to continue. " + ESTIMATE,
    access: "read",
    input: {
      from: localDate.optional().describe("First local date (YYYY-MM-DD). Defaults to the same day as \"to\"."),
      to: localDate.optional().describe("Last local date (YYYY-MM-DD). Defaults to today in the user's time zone."),
      detail: z.enum(["compact", "full"]).optional().describe("How much to return per meal. Default compact."),
      id: uuid.optional().describe("Return just this meal, in full (e.g. an id from search_meals). from and to are then ignored."),
    },
    run: async (input) => {
      if (input.id) {
        const meal = await ownedMeal(input.id);
        if (meal.deleted) throw new ToolError("That meal is deleted. list_changes shows the deletion, and undo_change restores it.");
        return { meals: [presentMeal(meal, "full")] };
      }
      const range = dateRange(ctx, input.from, input.to, 1, 62);
      const [meals, water] = await Promise.all([listMeals(db, userId, range.from, range.to), listWater(db, userId, range.from, range.to)]);
      const shown: unknown[] = [];
      let used = 0;
      let cutAt: string | null = null;
      for (const date of [...new Set(meals.map((meal) => meal.date))].sort()) {
        const day = meals.filter((meal) => meal.date === date).map((meal) => presentMeal(meal, input.detail ?? "compact"));
        const size = JSON.stringify(day).length;
        if (shown.length > 0 && used + size > LIST_BUDGET_CHARS) {
          cutAt = date;
          break;
        }
        shown.push(...day);
        used += size;
      }
      return {
        from: range.from,
        to: cutAt ? addDays(cutAt, -1) : range.to,
        meals: shown,
        water: water.filter((entry) => cutAt === null || entry.date < cutAt).map((entry) => ({ id: entry.id, date: entry.date, localTime: localTime(entry.at, entry.utcOffsetSeconds), volumeMl: entry.volumeMl })),
        ...(cutAt ? { more: { from: cutAt, to: range.to, hint: `The result was getting long, so it stops before ${cutAt}. Call list_meals again with from ${cutAt} and to ${range.to} for the rest.` } } : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_nutrition_summary",
    title: "Get nutrition summary",
    description:
      "Returns nutrient totals per local day (energy in kcal, protein, carbohydrate, fat, fibre, sugar, added sugar, saturated and trans fat in grams, sodium and caffeine in mg) and water in ml, " +
      "the average per day, and the last day of the range judged against the user's targets and limits. Defaults to the last 7 days; use the same date for from and to for one day. " +
      "Where a day has activity data, \"activeEnergy\" gives the energy burned in exercise and the part counted against intake, and \"netEnergyKcal\" is intake minus that part; the energy budget is judged on it, and the goal itself stays as set. Days with nothing logged are absent, never zero. A nutrient listed under \"incomplete\" was missing on some items that day, so its total undercounts; such days, and days where the nutrient was not recorded at all, are left out of that nutrient's average (\"averageDaysCounted\" says how many days each average rests on when it is fewer than the days with meals). " + ESTIMATE,
    access: "read",
    widget: { key: "nutrition-summary" },
    input: {
      from: localDate.optional().describe("First local date to include (YYYY-MM-DD)."),
      to: localDate.optional().describe("Last local date to include (YYYY-MM-DD). Defaults to today in the user's time zone."),
      includeOtherNutrients: z.boolean().optional().describe("Also sum vitamins, minerals and other nutrients over the range. Few foods carry them, so these sums are usually far from complete. Default false."),
    },
    run: async (input) => {
      const range = dateRange(ctx, input.from, input.to, 7, 370);
      const [days, active] = await Promise.all([getNutritionDays(db, userId, range.from, range.to), countedActiveEnergy(db, userId, range.from, range.to)]);
      // Exercise energy counted against intake, where the day has activity data; the calorie goal itself never changes.
      const activity = (day: { date: string; meals: number; totals: { energyKcal: number | null } }) => {
        const energy = active.get(day.date);
        if (!energy) return {};
        return { activeEnergy: { burnedKcal: energy.burnedKcal, countedKcal: energy.countedKcal }, ...(day.meals > 0 && day.totals.energyKcal !== null ? { netEnergyKcal: Number((day.totals.energyKcal - energy.countedKcal).toFixed(1)) } : {}) };
      };
      const { daysWithMeals, average, daysCounted } = averageNutrients(days);
      const fewer = Object.fromEntries(Object.entries(daysCounted).filter(([key, count]) => count < daysWithMeals && !kit.hidden.has(key as HeadlineNutrient)));
      const goals = goalsOn(await getGoalHistory(db, userId), range.to);
      const last = days.find((day) => day.date === range.to) ?? null;
      return {
        ...range,
        days: days.map((day) => ({ date: day.date, meals: day.meals, ...presentTotals(day), ...(day.waterMl === null ? {} : { waterMl: day.waterMl }), ...activity(day) })),
        daysWithMeals,
        averagePerDayWithMeals: kit.shown(average),
        ...(Object.keys(fewer).length ? { averageDaysCounted: fewer } : {}),
        goals: goals ? shownGoals(goals) : null,
        goalProgress: goals ? { date: range.to, ...presentLines(judgeDay(last, goals, { alcohol: kit.alcohol, countedKcal: active.get(range.to)?.countedKcal })) } : null,
        ...(input.includeOtherNutrients ? { otherNutrients: await getOtherNutrientTotals(db, userId, range.from, range.to) } : {}),
        ...(goals && goals.effectiveFrom > range.from ? { goalsNote: `These goals apply from ${goals.effectiveFrom}; earlier days had other goals (see get_nutrition_goals).` } : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_food_library",
    title: "Get saved meals and custom foods",
    description:
      "Lists the user's saved meals (meals they eat often, ready to log again with log_meal and savedMealId or savedMealName) and their custom foods (foods they defined themselves, usable as \"food\" with source user_food). " +
      "A saved meal's figures are for one serving. Its items are numbered; log_meal can set one item's amount or leave one out by that number or its name. \"query\" narrows the list by name; detail \"full\" adds each item's figures and sources. " +
      "Check here before asking the user to describe a regular meal again.",
    access: "read",
    input: {
      query: z.string().min(1).max(100).optional().describe("Only saved meals and custom foods whose name contains all of these words."),
      detail: z.enum(["compact", "full"]).optional().describe("compact (default): items as short lines. full: each item's figures and where they came from."),
    },
    run: async (input) => {
      const tokens = input.query ? queryTokens(input.query) : [];
      const named = (name: string) => tokens.every((token) => name.toLowerCase().includes(token));
      const [meals, customFoods] = await Promise.all([listSavedMeals(db, userId), listUserFoods(db, userId)]);
      return {
        savedMeals: meals
          .filter((meal) => named(meal.name))
          .map((meal) => {
            const full = presentItems(meal.items);
            return compact({
              id: meal.id,
              name: meal.name,
              mealType: meal.mealType,
              note: meal.note,
              perServing: presentTotals(meal),
              sources: input.detail === "full" ? full.sources : null,
              items: !meal.itemised
                ? null
                : input.detail === "full"
                  ? full.items
                  : meal.items.map((item, index) => `${index + 1}. ${item.name}${item.quantity === null ? "" : ` (${item.quantity}${item.unit ? ` ${item.unit}` : ""})`}`),
            });
          }),
        customFoods: customFoods.filter((food) => named(food.name)).map((food) => presentFood(userFoodFacts(food), true)),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_nutrition_goals",
    title: "Get nutrition goals",
    description:
      `Returns the user's nutrition goals in force today and the history of earlier ones. ${GOAL_HELP} Energy is in kcal, water in ml, sodium and caffeine in mg, the rest in grams, weight in kg. ` +
      "A missing goal means none is set; a limit of 0 means none at all. Goals are the user's own choices; Supabody does not recommend any. get_goal_progress judges a day against them.",
    access: "read",
    input: {},
    run: async () => {
      const history = await getGoalHistory(db, userId);
      const current = goalsOn(history, ctx.today);
      return { current: current ? shownGoals(current) : null, history: history.map((goals) => shownGoals(goals)) };
    },
  });

  // ---------- writes ----------

  defineTool(server, ctx, z, {
    name: "log_meal",
    title: "Log a meal",
    description:
      "Records something the user ate or drank, from a description, a photo you looked at, a label or a barcode. Give exactly one of: \"items\" (each food separately, preferred), \"totals\" (figures for the whole meal), or a saved meal (\"savedMealId\" or \"savedMealName\"). " +
      "Each item needs energyKcal, proteinG, carbsG and fatG: give them yourself (an estimate from the portion you see or are told is fine) or reference a food from search_foods with the quantity eaten. " +
      "fibreG, sugarG, addedSugarG, saturatedFatG and sodiumMg go on every item or on none, and sugarG always comes with addedSugarG; estimate them rather than leaving them out, because a missing figure keeps the day out of that nutrient's average and goals. 0 means the food has none; leaving a figure out means not measured. " +
      "caffeineMg, alcoholG and transFatG only where the food has them. Say where your figures come from with \"source\". With a saved meal, \"servings\" scales all of it, \"itemAmounts\" sets single items to another amount and \"leaveOut\" drops items for this one logging. The time defaults to now. " + ESTIMATE,
    access: "write",
    widget: { key: "meal-logged", data: mealDayGoals },
    input: {
      at: when.optional(),
      mealType: z.enum(MEAL_TYPES).optional().describe("Which meal it was, as the user calls it. Do not guess it from the time of day. Defaults to the saved meal's type, otherwise \"other\"."),
      name: z.string().min(1).max(120).optional().describe("Short title, e.g. \"Porridge with banana\". Meals with the same title are counted together by search_meals."),
      note: z.string().min(1).max(500).optional().describe("Anything worth remembering about it."),
      items: itemsInput.optional().describe("The foods in the meal."),
      totals: totalsInput.optional(),
      savedMealId: uuid.optional().describe("Log this saved meal."),
      savedMealName: z.string().min(1).max(120).optional().describe("Log the saved meal with exactly this name (upper and lower case do not matter)."),
      servings: z.number().positive().max(MAX_SERVINGS).optional().describe("With a saved meal: how many servings were eaten (default 1)."),
      itemAmounts: z
        .array(z.object({ item: itemRef.describe("The item's number in the saved meal (1 = first) or its exact name."), quantity: z.number().positive().max(100_000).describe("The amount eaten this time, in the item's saved unit.") }))
        .min(1)
        .max(MAX_ITEMS_PER_MEAL)
        .optional()
        .describe("With a saved meal: items eaten in another amount than saved. Their figures are scaled to the amount; servings does not apply to them."),
      leaveOut: z.array(itemRef).min(1).max(MAX_ITEMS_PER_MEAL).optional().describe("With a saved meal: items not eaten this time, by number or exact name."),
      idempotencyKey,
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      const duplicate = async () => {
        const existing = input.idempotencyKey ? await findEntryByKey(db, userId, "meal", input.idempotencyKey) : null;
        if (!existing) return null;
        if (existing.deleted) throw new ToolError("A meal was already logged with this idempotencyKey and has since been deleted, so nothing was saved. To log it again, use a new key.");
        const meal = (await getMeal(db, userId, existing.id))!;
        return { saved: true, deduplicated: true, note: "This call was already made with the same idempotencyKey; nothing was written again.", meal: presentMeal(meal, "full"), daySoFar: await dayAfter(meal.date) };
      };
      const repeated = await duplicate();
      if (repeated) return repeated;

      const savedRef = input.savedMealId !== undefined || input.savedMealName !== undefined;
      if (input.savedMealId !== undefined && input.savedMealName !== undefined) throw new ToolError("Give savedMealId or savedMealName, not both.");
      if ([input.items !== undefined, input.totals !== undefined, savedRef].filter(Boolean).length !== 1) throw new ToolError("Give exactly one of items, totals, or a saved meal (savedMealId or savedMealName).");
      if (!savedRef && (input.servings !== undefined || input.itemAmounts !== undefined || input.leaveOut !== undefined)) {
        throw new ToolError("servings, itemAmounts and leaveOut only apply when logging a saved meal. For other meals give each item's quantity directly.");
      }
      const at = userTime(ctx, input.at);
      let items: SavedMealItem[];
      let itemised = true;
      let checked: CheckedMeal | null = null;
      let savedMealId: string | null = null;
      let { name, mealType } = input;
      if (savedRef) {
        const all = await listSavedMeals(db, userId);
        const saved = input.savedMealId ? all.find((meal) => meal.id === input.savedMealId) : all.find((meal) => meal.name.trim().toLowerCase() === input.savedMealName!.trim().toLowerCase());
        if (!saved) {
          throw new ToolError(
            input.savedMealId
              ? "No saved meal with that id. Call get_food_library to see the user's saved meals."
              : `No saved meal is named "${input.savedMealName}". Call get_food_library (or search_meals) to find the exact name, or log the meal with items.`,
          );
        }
        // Checked when it was saved; leaving items out cannot break a rule.
        items = portionSavedMeal(saved, input.servings ?? 1, input.itemAmounts ?? [], input.leaveOut ?? []);
        itemised = saved.itemised;
        savedMealId = saved.id;
        name ??= saved.name;
        mealType ??= saved.mealType ?? undefined;
      } else if (input.items) {
        items = await resolveItems(input.items);
        checked = rules(() => checkMealItems(items, { itemised: true }));
      } else {
        items = [totalsItem(name, input.totals!)];
        itemised = false;
        checked = rules(() => checkMealItems(items, { itemised: false }));
      }
      let record: MealRecord;
      try {
        record = await createMeal(db, userId, {
          at, timeZone: ctx.profile.timeZone, name: name ?? null, mealType: mealType ?? "other", note: input.note ?? null, itemised, savedMealId, items, idempotencyKey: input.idempotencyKey,
        });
      } catch (error) {
        // The same call arrived twice at once and the other one wrote the meal.
        const other = error instanceof DuplicateEntryError ? await duplicate() : null;
        if (other) return other;
        throw error;
      }
      const meal = (await getMeal(db, userId, record.id))!;
      const changeId = await audit(ctx, { tool: "log_meal", entityType: "meal", entityId: meal.id, action: "create", after: { name: meal.name, at: meal.at, mealType: meal.mealType, energyKcal: meal.totals.energyKcal } });
      return { saved: true, changeId, meal: presentMeal(meal, "full"), daySoFar: await dayAfter(meal.date), ...afterSave(checked, items) };
    },
  });

  const itemChange = z.object({
    id: uuid.describe("Item id from list_meals with detail \"full\"."),
    name: z.string().min(1).max(160).optional(),
    quantity: z.number().positive().max(100_000).optional(),
    unit: z.string().min(1).max(24).optional(),
    ...nutrientShape,
    source: totalsInput.shape.source,
    sources: totalsInput.shape.sources,
    otherNutrients: otherNutrientsInput,
  });

  defineTool(server, ctx, z, {
    name: "update_meal",
    title: "Update a meal",
    description:
      "Corrects a logged meal. Give only what changes; everything else stays as it is, including where each figure came from. " +
      "at, mealType, name and note change the meal itself (null removes the name or note). For the items: addItems adds, updateItems changes items by id (a figure set to null becomes not measured), removeItemIds removes, replaceItems swaps the whole list. " +
      "When only an item's quantity changes (same unit), its figures are scaled to match. totals changes the figures of a meal logged as totals only (give just the ones that change), or turns an itemised meal into totals only. " +
      "The rules of log_meal apply to the result. Item ids come from list_meals with detail \"full\". The change can be reversed with undo_change.",
    access: "write",
    widget: { key: "meal-logged", data: mealDayGoals },
    destructive: true,
    input: {
      id: uuid.describe("Meal id from list_meals."),
      at: when.optional(),
      mealType: z.enum(MEAL_TYPES).optional().describe("New meal type."),
      name: z.string().min(1).max(120).nullable().optional().describe("New title; null removes it."),
      note: z.string().min(1).max(500).nullable().optional().describe("New note; null removes it."),
      addItems: itemsInput.optional().describe("Items to add."),
      updateItems: z.array(itemChange).min(1).max(MAX_ITEMS_PER_MEAL).optional().describe("Items to change. Give only the fields that change."),
      removeItemIds: z.array(uuid).min(1).max(MAX_ITEMS_PER_MEAL).optional().describe("Ids of items to remove."),
      replaceItems: itemsInput.optional().describe("A whole new list of items, replacing the current ones."),
      totals: totalsInput.optional(),
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      const meal = await ownedMeal(input.id);
      if (meal.deleted) throw new ToolError("That meal is deleted. Undo the deletion first (list_changes, then undo_change).");
      const itemEdits = input.addItems !== undefined || input.updateItems !== undefined || input.removeItemIds !== undefined;
      if ([itemEdits, input.replaceItems !== undefined, input.totals !== undefined].filter(Boolean).length > 1) {
        throw new ToolError("Give one kind of item change: addItems/updateItems/removeItemIds, or replaceItems, or totals.");
      }
      if (!itemEdits && !input.replaceItems && !input.totals && input.at === undefined && input.mealType === undefined && input.name === undefined && input.note === undefined) {
        throw new ToolError("Nothing to change. Give at least one of at, mealType, name, note, addItems, updateItems, removeItemIds, replaceItems or totals.");
      }
      if (itemEdits && !meal.itemised) throw new ToolError("This meal was logged as totals only, so it has no items to edit. Pass totals with the figures that change, or replaceItems to break it into items.");
      const before = toRecord(meal);
      const after: MealRecord = { ...before, items: before.items.map((item) => ({ ...item, nutrients: { ...item.nutrients }, otherNutrients: { ...item.otherNutrients } })) };
      if (input.at !== undefined) {
        const at = userTime(ctx, input.at);
        after.at = at.instant.toISOString();
        after.utcOffsetSeconds = at.utcOffsetSeconds;
        after.timeZone = ctx.profile.timeZone;
      }
      if (input.mealType !== undefined) after.mealType = input.mealType;
      if (input.name !== undefined) after.name = input.name;
      if (input.note !== undefined) after.note = input.note;

      if (input.totals && !meal.itemised) {
        const item = after.items[0]!;
        const sent = new Set(HEADLINE_KEYS.filter((key) => input.totals![key] !== undefined));
        const base = { nutrients: { ...item.nutrients }, nutrientSources: item.nutrientSources };
        for (const key of sent) item.nutrients[key] = input.totals[key] ?? null;
        item.nutrientSources = relabel(base, item.nutrients, sent, { source: input.totals.source, sources: input.totals.sources });
        if (input.totals.otherNutrients !== undefined) item.otherNutrients = input.totals.otherNutrients;
      } else if (input.totals) {
        after.items = [{ ...totalsItem(after.name, input.totals), id: randomUUID() }];
        after.itemised = false;
      }
      if (input.replaceItems) {
        after.items = (await resolveItems(input.replaceItems)).map((item) => ({ ...item, id: randomUUID() }));
        after.itemised = true;
      }
      for (const id of input.removeItemIds ?? []) {
        if (!after.items.some((item) => item.id === id)) throw new ToolError(`This meal has no item with id ${id}. Use list_meals with detail "full" to see its items.`);
        after.items = after.items.filter((item) => item.id !== id);
      }
      for (const change of input.updateItems ?? []) {
        const item = after.items.find((candidate) => candidate.id === change.id);
        if (!item) throw new ToolError(`This meal has no item with id ${change.id}. Use list_meals with detail "full" to see its items.`);
        const sent = new Set(HEADLINE_KEYS.filter((key) => change[key] !== undefined));
        const figuresGiven = sent.size > 0 || change.otherNutrients !== undefined;
        const amountChanged = (change.quantity !== undefined && change.quantity !== item.quantity) || (change.unit !== undefined && change.unit !== item.unit);
        if (amountChanged && !figuresGiven) {
          const unit = change.unit ?? item.unit;
          const quantity = change.quantity ?? item.quantity;
          if (unit === item.unit && item.quantity && quantity) {
            // Scaled figures are the same figures: they keep their sources.
            Object.assign(item, scaleItem(item, quantity / item.quantity));
          } else if (item.foodSource && item.foodId && quantity && unit) {
            const [resolved] = await resolveItems([{ name: item.name, quantity, unit, food: { source: item.foodSource, id: item.foodId } }]);
            item.nutrients = resolved!.nutrients;
            item.otherNutrients = resolved!.otherNutrients;
            item.nutrientSources = resolved!.nutrientSources ?? null;
          } else {
            throw new ToolError(`"${item.name}": the amount changed in a way Supabody cannot rescale. Give the new nutrient figures (energyKcal, proteinG, carbsG, fatG and the others you know) along with the new quantity.`);
          }
        }
        if (change.name !== undefined) item.name = change.name;
        if (change.quantity !== undefined) item.quantity = change.quantity;
        if (change.unit !== undefined) item.unit = change.unit;
        const base = { nutrients: { ...item.nutrients }, nutrientSources: item.nutrientSources };
        for (const key of sent) item.nutrients[key] = change[key] ?? null;
        item.nutrientSources = relabel(base, item.nutrients, sent, { source: change.source, sources: change.sources });
        if (change.otherNutrients !== undefined) item.otherNutrients = change.otherNutrients;
      }
      for (const added of await resolveItems(input.addItems ?? [])) after.items.push({ ...added, id: randomUUID() });
      // A change that leaves the figures alone (time, type, title, note) must work on meals logged before these rules.
      const figuresChanged = itemEdits || input.replaceItems !== undefined || input.totals !== undefined;
      const checked = figuresChanged ? rules(() => checkMealItems(after.items, { itemised: after.itemised })) : null;

      await replaceMeal(db, userId, after);
      const changeId = await audit(ctx, { tool: "update_meal", entityType: "meal", entityId: meal.id, action: "update", before, after });
      const updated = (await getMeal(db, userId, meal.id))!;
      return { saved: true, changeId, meal: presentMeal(updated, "full"), daySoFar: await dayAfter(updated.date), ...afterSave(checked, figuresChanged ? after.items : []) };
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_meal",
    title: "Delete a meal",
    description: "Removes a logged meal with all its items, e.g. a duplicate or a mistake. To remove single items, use update_meal with removeItemIds. It can be restored with undo_change.",
    access: "write",
    destructive: true,
    input: { id: uuid.describe("Meal id from list_meals.") },
    run: async ({ id }) => {
      const meal = await ownedMeal(id);
      if (meal.deleted) throw new ToolError("That meal is already deleted.");
      await setNutritionEventDeleted(db, userId, id, true);
      const changeId = await audit(ctx, { tool: "delete_meal", entityType: "meal", entityId: id, action: "delete", before: { name: meal.name, at: meal.at, mealType: meal.mealType, energyKcal: meal.totals.energyKcal } });
      return { deleted: true, changeId, daySoFar: await dayAfter(meal.date) };
    },
  });

  defineTool(server, ctx, z, {
    name: "log_water",
    title: "Log water",
    description:
      "Records water the user drank, in millilitres (a glass is about 250 ml, a cup 240 ml, 1 fl oz is 29.6 ml). The time defaults to now. Drinks with energy or caffeine (coffee, juice, sports drinks) belong in log_meal instead. " +
      "Body weight is logged with log_measurement, not here.",
    access: "write",
    input: {
      volumeMl: z.number().positive().max(5000).describe("Volume in millilitres."),
      at: when.optional(),
      idempotencyKey,
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      const result = async (id: string, extra: object) => {
        const entry = (await getWater(db, userId, id))!;
        const day = await dayAfter(entry.date);
        const target = goalsOn(await getGoalHistory(db, userId), entry.date)?.waterMl ?? null;
        return { saved: true, ...extra, id, date: entry.date, volumeMl: entry.volumeMl, dayTotalMl: "waterMl" in day ? day.waterMl : entry.volumeMl, ...(target === null ? {} : { dayTargetMl: target }) };
      };
      const duplicate = async () => {
        const existing = input.idempotencyKey ? await findEntryByKey(db, userId, "hydration", input.idempotencyKey) : null;
        if (!existing) return null;
        if (existing.deleted) throw new ToolError("Water was already logged with this idempotencyKey and has since been deleted, so nothing was saved. To log it again, use a new key.");
        return result(existing.id, { deduplicated: true, note: "This call was already made with the same idempotencyKey; nothing was written again." });
      };
      const repeated = await duplicate();
      if (repeated) return repeated;
      const at = userTime(ctx, input.at);
      let id: string;
      try {
        id = await createWater(db, userId, { at, timeZone: ctx.profile.timeZone, volumeMl: input.volumeMl, idempotencyKey: input.idempotencyKey });
      } catch (error) {
        const other = error instanceof DuplicateEntryError ? await duplicate() : null;
        if (other) return other;
        throw error;
      }
      const entry = (await getWater(db, userId, id))!;
      const changeId = await audit(ctx, { tool: "log_water", entityType: "water", entityId: id, action: "create", after: { at: entry.at, volumeMl: entry.volumeMl } });
      return result(id, { changeId });
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_water",
    title: "Delete a water entry",
    description: "Removes one logged water entry, e.g. one entered twice. Ids come from list_meals (under \"water\") or from log_water. It can be restored with undo_change.",
    access: "write",
    destructive: true,
    input: { id: uuid.describe("Water entry id.") },
    run: async ({ id }) => {
      const entry = await getWater(db, userId, id);
      if (!entry) throw new ToolError("No water entry with that id. Use list_meals for that day to find valid ids.");
      if (entry.deleted) throw new ToolError("That water entry is already deleted.");
      await setNutritionEventDeleted(db, userId, id, true);
      const changeId = await audit(ctx, { tool: "delete_water", entityType: "water", entityId: id, action: "delete", before: { at: entry.at, volumeMl: entry.volumeMl } });
      return { deleted: true, changeId };
    },
  });

  defineTool(server, ctx, z, {
    name: "save_meal",
    title: "Save a meal for reuse",
    description:
      "Keeps a meal the user eats often so it can be logged again in one step (log_meal with savedMealId or savedMealName). The figures are for one serving. " +
      "To create one, give a name and one of: \"fromMealId\" (copy a logged meal), \"items\" or \"totals\". To change one, pass its id and only what changes: the name, type or note, or a new set of items or totals. " +
      "Names are unique; check get_food_library first to avoid duplicates. Meals already logged from a saved meal never change when it is updated. This does not log anything.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.optional().describe("Id of the saved meal to change. Leave out to create a new one."),
      name: z.string().min(1).max(100).optional().describe("Name the user will recognise, e.g. \"Usual breakfast\". Required for a new saved meal."),
      mealType: z.enum(MEAL_TYPES).nullable().optional().describe("Meal type to use when it is logged; null removes it."),
      note: z.string().min(1).max(500).nullable().optional().describe("Optional note; null removes it."),
      fromMealId: uuid.optional().describe("Copy the items of this logged meal."),
      items: itemsInput.optional().describe("The foods in one serving."),
      totals: totalsInput.optional(),
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      const all = await listSavedMeals(db, userId);
      const previous = input.id ? (all.find((meal) => meal.id === input.id) ?? null) : null;
      if (input.id && !previous) throw new ToolError("No saved meal with that id. Call get_food_library to find valid ids, or leave id out to create one.");
      const given = [input.fromMealId, input.items, input.totals].filter((value) => value !== undefined).length;
      if (given > 1 || (!previous && given !== 1)) throw new ToolError(previous ? "Give at most one of fromMealId, items or totals." : "Give exactly one of fromMealId, items or totals.");
      const name = (input.name ?? previous?.name)?.trim();
      if (!name) throw new ToolError("A new saved meal needs a name.");
      if (previous && given === 0 && input.name === undefined && input.mealType === undefined && input.note === undefined) throw new ToolError("Nothing to change. Give a new name, mealType, note, items, totals or fromMealId.");
      const clash = all.find((meal) => meal.id !== previous?.id && meal.name.trim().toLowerCase() === name.toLowerCase());
      if (clash) throw new ToolError(`The user already has a saved meal named "${clash.name}" (id ${clash.id}). Pass that id to change it, or choose another name.`);
      if (!previous && all.length >= MAX_SAVED_MEALS) throw new ToolError(`The user has ${all.length} saved meals, which is the most Supabody keeps. Delete one they no longer use with delete_saved_item first.`);

      let items: SavedMealItem[] = previous?.items ?? [];
      let itemised = previous?.itemised ?? true;
      let mealType = input.mealType !== undefined ? input.mealType : (previous?.mealType ?? null);
      let checked: CheckedMeal | null = null;
      if (input.fromMealId) {
        const meal = await ownedMeal(input.fromMealId);
        items = meal.items.map(({ id: _id, ...item }) => item);
        itemised = meal.itemised;
        if (input.mealType === undefined && !previous) mealType = meal.mealType;
      } else if (input.items) {
        items = await resolveItems(input.items);
        itemised = true;
        checked = rules(() => checkMealItems(items, { itemised: true }));
      } else if (input.totals) {
        items = [totalsItem(name, input.totals)];
        itemised = false;
        checked = rules(() => checkMealItems(items, { itemised: false }));
      }
      const values = { name, mealType, note: input.note !== undefined ? input.note : (previous?.note ?? null), itemised, items };
      const id = await putSavedMeal(db, userId, values, input.id);
      const before = previous ? { name: previous.name, mealType: previous.mealType, note: previous.note, itemised: previous.itemised, items: previous.items } : null;
      const changeId = await audit(ctx, { tool: "save_meal", entityType: "saved_meal", entityId: id, action: previous ? "update" : "create", before, after: values });
      return { saved: true, changeId, id, name, perServing: presentTotals(sumNutrients(items)), ...afterSave(checked ? { ...checked, notMeasured: [] } : null, given ? items : []) };
    },
  });

  defineTool(server, ctx, z, {
    name: "save_custom_food",
    title: "Save a custom food",
    description:
      "Defines a food of the user's own, e.g. a home recipe or a product no database has, from the figures on its label or the user's description. State the serving the figures are for (servingQuantity and servingUnit, e.g. 100 g, 250 ml or 1 bar). " +
      "It then appears in search_foods and can be logged as \"food\" with source user_food. Give addedSugarG whenever you give sugarG. Pass an id to replace an existing custom food.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.optional().describe("Id of the custom food to replace. Leave out to create a new one."),
      name: z.string().min(1).max(160).describe("Name of the food."),
      brand: z.string().min(1).max(120).optional().describe("Brand or maker."),
      barcode: barcode.optional().describe("Barcode, so a later barcode lookup finds it."),
      servingQuantity: z.number().positive().max(100_000).describe("Amount the figures are for, e.g. 100."),
      servingUnit: z.string().min(1).max(24).describe("Unit of that amount: g, ml, or a name such as bar, slice, portion."),
      ...nutrientShape,
      otherNutrients: otherNutrientsInput,
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      const nutrients = toNutrients(input);
      rules(() => checkMealItems([{ name: input.name, nutrients }], { itemised: false, subject: `"${input.name}"` }));
      const values = { name: input.name, brand: input.brand ?? null, barcode: input.barcode ?? null, servingQuantity: input.servingQuantity, servingUnit: input.servingUnit.trim(), nutrients, otherNutrients: input.otherNutrients ?? {} };
      const previous = input.id ? await getUserFood(db, userId, input.id) : null;
      if (input.id && !previous) throw new ToolError("No custom food with that id. Call get_food_library to find valid ids, or leave id out to create one.");
      const id = await putUserFood(db, userId, values, input.id);
      const before = previous ? { ...previous, id: undefined } : null;
      const changeId = await audit(ctx, { tool: "save_custom_food", entityType: "custom_food", entityId: id, action: previous ? "update" : "create", before, after: values });
      return { saved: true, changeId, food: presentFood(userFoodFacts({ id, ...values }), true) };
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_saved_item",
    title: "Delete a saved meal or custom food",
    description: "Removes a saved meal or a custom food from the user's library. Meals already logged from it stay as they are. It can be restored with undo_change.",
    access: "write",
    destructive: true,
    input: {
      kind: z.enum(["saved_meal", "custom_food"]).describe("What to delete."),
      id: uuid.describe("Its id, from get_food_library."),
    },
    run: async ({ kind, id }) => {
      if (kind === "saved_meal") {
        const meal = await getSavedMeal(db, userId, id);
        if (!meal) throw new ToolError("No saved meal with that id. Call get_food_library to find valid ids.");
        await deleteSavedMeal(db, userId, id);
        const changeId = await audit(ctx, { tool: "delete_saved_item", entityType: "saved_meal", entityId: id, action: "delete", before: { name: meal.name, mealType: meal.mealType, note: meal.note, itemised: meal.itemised, items: meal.items } });
        return { deleted: true, changeId };
      }
      const food = await getUserFood(db, userId, id);
      if (!food) throw new ToolError("No custom food with that id. Call get_food_library to find valid ids.");
      await deleteUserFood(db, userId, id);
      const { id: _id, ...before } = food;
      const changeId = await audit(ctx, { tool: "delete_saved_item", entityType: "custom_food", entityId: id, action: "delete", before });
      return { deleted: true, changeId };
    },
  });

  const target = (max: number, text: string) => z.number().positive().max(max).nullable().optional().describe(`${text} Null removes the target.`);
  const limit = (max: number, text: string) => z.number().min(0).max(max).nullable().optional().describe(`${text} 0 means none at all; null removes the limit.`);
  defineTool(server, ctx, z, {
    name: "set_nutrition_goals",
    title: "Set nutrition goals",
    description:
      `Sets the user's nutrition goals from a date. ${GOAL_HELP} Give only the values that change; the others carry over, and null removes one. ` +
      "Earlier days keep the goals they had. Set only goals the user chose or agreed to; Supabody does not recommend intakes or weights, and this is not dietary or medical advice.",
    access: "write",
    destructive: true,
    input: {
      effectiveFrom: localDate.optional().describe("Local date (YYYY-MM-DD) from which the goals apply. Defaults to today."),
      energyKcal: target(20_000, "Daily energy budget in kilocalories."),
      proteinG: target(1500, "Daily protein to reach, in grams."),
      carbsG: target(3000, "Daily carbohydrate to reach, in grams."),
      fatG: target(1500, "Daily fat to reach, in grams."),
      fibreG: target(500, "Daily fibre to reach, in grams."),
      waterMl: target(20_000, "Daily water to reach, in millilitres."),
      sugarG: limit(3000, "Most total sugar per day, in grams."),
      addedSugarG: limit(3000, "Most added sugar per day, in grams."),
      saturatedFatG: limit(1500, "Most saturated fat per day, in grams."),
      sodiumMg: limit(20_000, "Most sodium per day, in milligrams (not salt)."),
      caffeineMg: limit(5000, "Most caffeine per day, in milligrams."),
      alcoholG: limit(500, "Most pure alcohol per day, in grams (a US standard drink is 14 g, a UK unit 8 g)."),
      targetWeightKg: z.number().min(20).max(500).nullable().optional().describe("The body weight the user is aiming for, in kilograms. Null removes it."),
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      const effectiveFrom = input.effectiveFrom ?? ctx.today;
      if (effectiveFrom > addDays(ctx.today, 366)) throw new ToolError(`effectiveFrom (${effectiveFrom}) is more than a year ahead; today is ${ctx.today} for the user.`);
      const changes = Object.fromEntries(NUTRITION_GOAL_KEYS.flatMap((key) => (input[key] === undefined ? [] : [[key, input[key]]]))) as Partial<NutritionGoalValues>;
      if (Object.keys(changes).length === 0) throw new ToolError(`Give at least one goal to set or remove: ${NUTRITION_GOAL_KEYS.join(", ")}.`);
      const { stored, previous } = await setNutritionGoals(db, userId, effectiveFrom, changes);
      const changeId = await audit(ctx, { tool: "set_nutrition_goals", entityType: "nutrition_goals", entityId: effectiveFrom, action: previous ? "update" : "create", before: previous, after: stored });
      return {
        saved: true,
        changeId,
        effectiveFrom,
        goals: shownGoals(stored),
        ...(changes.alcoholG != null && !kit.alcohol ? { note: "The alcohol limit was saved, but alcohol tracking is off for this user, so it is not shown. set_alcohol_tracking switches it on if the user wants." } : {}),
      };
    },
  });

  registerMoreNutritionTools(server, ctx, kit);
}

/** Reverses a nutrition change for undo_change. Returns false when the change is not a nutrition one. */
export async function revertNutrition(ctx: ToolContext, change: typeof auditLog.$inferSelect): Promise<boolean> {
  const { db, userId } = ctx;
  /* eslint-disable @typescript-eslint/no-explicit-any -- before/after are JSON snapshots written by the tools above */
  const before = change.before as any;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  switch (change.entityType) {
    case "meal":
      if (change.action === "update") await replaceMeal(db, userId, before as MealRecord);
      else await setNutritionEventDeleted(db, userId, change.entityId, change.action === "create");
      return true;
    case "water":
      await setNutritionEventDeleted(db, userId, change.entityId, change.action === "create");
      return true;
    case "saved_meal":
      if (change.action === "create") await deleteSavedMeal(db, userId, change.entityId);
      else await putSavedMeal(db, userId, before, change.entityId);
      return true;
    case "custom_food":
      if (change.action === "create") await deleteUserFood(db, userId, change.entityId);
      else await putUserFood(db, userId, before, change.entityId);
      return true;
    case "nutrition_goals":
      // Snapshots written before a goal existed lack its key; setNutritionGoals would carry the current value over, so every key is named.
      if (before) await setNutritionGoals(db, userId, change.entityId, Object.fromEntries(NUTRITION_GOAL_KEYS.map((key) => [key, before[key] ?? null])) as NutritionGoalValues);
      else await deleteNutritionGoals(db, userId, change.entityId);
      return true;
    case "alcohol_setting":
      await setAlcoholSetting(db, userId, before as AlcoholSetting);
      return true;
    default:
      return false;
  }
}
