import { MEAL_TYPES } from "@supabody/shared";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { type auditLog as AuditLog, auditLog } from "../../db/schema/index.js";
import {
  type PlannedMealRecord, type PlannedMealValues, claimPlannedMeal, deletePlannedMeals, insertPlannedMeals, putPlannedMeal, setPlannedMealLogged, updatePlannedMeal,
} from "../../ingest/meal-plan.js";
import { DuplicateEntryError, createMeal, findEntryByKey, setNutritionEventDeleted } from "../../ingest/nutrition.js";
import { addDays, parseUserTime } from "../../ingest/time.js";
import { MAX_PLANNED_MEALS, MAX_PLANNED_PER_CALL } from "../../nutrition/meal-rules.js";
import { type MealPlanDay, type PlannedMeal, countOpenPlannedMeals, findPlannedBatchByKey, getMealPlanDays, getPlannedMeal, listPlannedMeals } from "../../read/meal-plan.js";
import { getMeal } from "../../read/nutrition.js";
import { mealDayGoals } from "../widgets.js";
import { type ToolContext, ToolError, audit, defineTool } from "../context.js";
import { ESTIMATE, type NutritionKit, compact, idempotencyKey, localDate, mealContentShape, needNutritionConsent, userTime, uuid, when } from "./nutrition-shared.js";

/** How far ahead a meal may be planned. */
export const PLAN_AHEAD_DAYS = 92;
/** Longest range get_meal_plan lists. */
const MAX_RANGE_DAYS = 31;

const plannedFor = z
  .string()
  .min(10)
  .max(40)
  .describe("When the meal is planned for, from today to 92 days ahead: a local time in the user's time zone (\"2026-12-14T12:30\") or a date alone (\"2026-12-14\") for sometime that day.");

const mealTypeInput = z.enum(MEAL_TYPES).describe("Which meal it is, as the user calls it. Do not guess it from the time of day.");

/** The local date and, unless only a date was given, the local "HH:MM" a plan is for. */
function readPlannedFor(ctx: ToolContext, text: string): { plannedDate: string; plannedTime: string | null } {
  const parsed = parseUserTime(text, ctx.profile.timeZone);
  if (!parsed) throw new ToolError(`"${text}" is not a time I can read. Use local time like 2026-12-14T12:30, or a date like 2026-12-14.`);
  const local = new Date(parsed.instant.getTime() + parsed.utcOffsetSeconds * 1000).toISOString();
  const plannedDate = local.slice(0, 10);
  const plannedTime = /^\d{4}-\d{2}-\d{2}$/.test(text.trim()) ? null : local.slice(11, 16);
  const last = addDays(ctx.today, PLAN_AHEAD_DAYS);
  if (plannedDate < ctx.today) throw new ToolError(`${text} is before today (${ctx.today}). Meals already eaten are logged with log_meal.`);
  if (plannedDate > last) throw new ToolError(`${text} is more than ${PLAN_AHEAD_DAYS} days ahead. Plan meals up to ${last}.`);
  return { plannedDate, plannedTime };
}

export function registerMealPlanTools(server: McpServer, ctx: ToolContext, kit: NutritionKit): void {
  const { db, userId } = ctx;

  function presentPlanned(meal: PlannedMeal) {
    return compact({
      id: meal.id,
      date: meal.plannedDate,
      localTime: meal.plannedTime,
      mealType: meal.mealType,
      name: meal.name,
      state: meal.state,
      ...kit.presentTotals(meal),
      items: meal.itemised ? meal.items.map((item) => compact({ name: item.name, quantity: item.quantity, unit: item.unit })) : null,
      totalsOnly: meal.itemised ? null : true,
      note: meal.note,
      loggedMealId: meal.loggedEventId,
    });
  }

  function presentDay(day: MealPlanDay) {
    return {
      date: day.date,
      meals: day.meals.map(presentPlanned),
      ...(day.projection
        ? { projection: { meals: day.projection.day.meals, ...kit.presentTotals(day.projection.day), ...(day.projection.lines.length ? { goals: kit.presentLines(day.projection.lines) } : {}) } }
        : {}),
    };
  }

  const planDays = (from: string, to: string, onlyDates?: ReadonlySet<string>) =>
    getMealPlanDays(db, userId, from, to, ctx.today, { alcohol: kit.alcohol, ...(onlyDates ? { onlyDates } : {}) });

  async function ownedPlan(id: string): Promise<PlannedMeal> {
    const plan = await getPlannedMeal(db, userId, id, ctx.today);
    if (!plan) throw new ToolError("No planned meal with that id. Call get_meal_plan to find valid ids.");
    return plan;
  }

  // ---------- read ----------

  defineTool(server, ctx, z, {
    name: "get_meal_plan",
    title: "Get the meal plan",
    description:
      "Lists planned meals by day, each with the id the other meal-plan tools take. Each day from today on ends with its projection: the meals already logged that day plus the planned ones, against the user's goals for that day. " +
      "Planned meals are in no total, goal, trend or meal list until confirm_planned_meal logs them. Plans from the last 7 days that were never confirmed are listed under \"missed\": ask whether the user had them. " +
      "Defaults to today and the next 6 days; a range spans at most 31 days. Days with nothing planned are left out. " + ESTIMATE,
    access: "read",
    widget: { key: "meal-plan" },
    input: {
      from: localDate.optional().describe("First date (YYYY-MM-DD). Defaults to today."),
      to: localDate.optional().describe("Last date (YYYY-MM-DD). Defaults to 6 days after from."),
    },
    run: async (input) => {
      const from = input.from ?? ctx.today;
      const to = input.to ?? addDays(from, 6);
      if (from > to) throw new ToolError(`"from" (${from}) is after "to" (${to}).`);
      if (addDays(from, MAX_RANGE_DAYS - 1) < to) throw new ToolError(`A range spans at most ${MAX_RANGE_DAYS} days. Ask for a shorter one.`);
      const missedFrom = addDays(ctx.today, -7);
      const [days, recent] = await Promise.all([planDays(from, to), listPlannedMeals(db, userId, missedFrom, addDays(ctx.today, -1), ctx.today)]);
      // Missed plans inside the range are already in its days.
      const missed = recent.filter((meal) => meal.state === "missed" && (meal.plannedDate < from || meal.plannedDate > to));
      return {
        today: ctx.today,
        from,
        to,
        days: days.map(presentDay),
        ...(missed.length ? { missed: missed.map(presentPlanned) } : {}),
        ...(days.length === 0 && missed.length === 0 ? { hint: "Nothing is planned in this range. plan_meal puts meals on the plan." } : {}),
      };
    },
  });

  // ---------- writes ----------

  const plannedEntry = z.object({
    plannedFor,
    mealType: mealTypeInput.optional().describe("Which meal it is, as the user calls it. Do not guess it from the time of day. Defaults to the saved meal's type, otherwise \"other\"."),
    name: z.string().min(1).max(120).optional().describe("Short title, e.g. \"Chicken salad\". Required unless a saved meal is planned."),
    note: z.string().min(1).max(500).optional().describe("Anything worth remembering about it."),
    ...mealContentShape,
  });

  defineTool(server, ctx, z, {
    name: "plan_meal",
    title: "Plan meals",
    description:
      "Puts one or more meals on the user's meal plan, ahead of time (today up to 92 days ahead). A planned meal is in no total, goal, trend or meal list until confirm_planned_meal logs it as eaten. " +
      "Each entry is described as log_meal takes a meal: \"items\" (preferred), \"totals\", or a saved meal (\"savedMealId\" or \"savedMealName\", with \"servings\", \"itemAmounts\" and \"leaveOut\"), and the same rules for the figures apply. " +
      "Up to 30 meals per call, all planned or none. Returns the plans and each affected day's projection against the goals. " + ESTIMATE,
    access: "write",
    widget: { key: "meal-plan" },
    input: {
      meals: z.array(plannedEntry).min(1).max(MAX_PLANNED_PER_CALL).describe("The meals to plan."),
      idempotencyKey,
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      const replay = async () => {
        const first = input.idempotencyKey ? await findPlannedBatchByKey(db, userId, input.idempotencyKey) : null;
        if (!first) return null;
        const days = await planDays(first.plannedDate, first.plannedDate);
        return { saved: true, deduplicated: true, note: "This call was already made with the same idempotencyKey; nothing was written again.", today: ctx.today, days: days.map(presentDay) };
      };
      const repeated = await replay();
      if (repeated) return repeated;

      const open = await countOpenPlannedMeals(db, userId);
      if (open + input.meals.length > MAX_PLANNED_MEALS) {
        throw new ToolError(`The user has ${open} planned meals, and Supabody keeps at most ${MAX_PLANNED_MEALS}. Confirm or delete planned meals first (get_meal_plan lists them).`);
      }
      const values: PlannedMealValues[] = [];
      const notes: string[] = [];
      for (const [index, entry] of input.meals.entries()) {
        const label = input.meals.length > 1 ? `Meal ${index + 1}: ` : "";
        try {
          const slot = readPlannedFor(ctx, entry.plannedFor);
          const meal = await kit.resolveMealContent(entry);
          if (!meal.name) throw new ToolError("Give the meal a name.");
          values.push({ ...slot, mealType: meal.mealType ?? "other", name: meal.name, note: entry.note ?? null, itemised: meal.itemised, savedMealId: meal.savedMealId, items: meal.items });
          const after = kit.afterSave(meal.checked, meal.items);
          for (const note of after.notes ?? []) notes.push(`${label}${note}`);
          if (after.notMeasured) notes.push(`${label}no figure for ${after.notMeasured.join(", ")}: once logged, the day is left out of their averages and goals.`);
        } catch (error) {
          if (error instanceof ToolError) throw new ToolError(`${label}${error.message}${label ? " Nothing was planned." : ""}`);
          throw error;
        }
      }
      let ids: string[];
      try {
        ids = await insertPlannedMeals(db, userId, values, input.idempotencyKey);
      } catch (error) {
        const other = error instanceof DuplicateEntryError ? await replay() : null;
        if (other) return other;
        throw error;
      }
      const changeId = await audit(ctx, { tool: "plan_meal", entityType: "planned_meal_batch", entityId: randomUUID(), action: "create", after: { ids } });
      const dates = new Set(values.map((value) => value.plannedDate));
      const sorted = [...dates].sort();
      const days = await planDays(sorted[0]!, sorted.at(-1)!, dates);
      return { saved: true, changeId, plannedIds: ids, today: ctx.today, days: days.map(presentDay), ...(notes.length ? { notes } : {}) };
    },
  });

  defineTool(server, ctx, z, {
    name: "confirm_planned_meal",
    title: "Confirm a planned meal",
    description:
      "Logs a planned meal as eaten: it becomes an ordinary meal with the planned figures and items, and counts from then on. " +
      "Without \"at\" the meal keeps its planned time once that has passed (noon for a past day planned without a time), and is stamped with the current time when the plan is still ahead. " +
      "A meal eaten differently from the plan is corrected afterwards with update_meal. Missed plans can be confirmed too. " + ESTIMATE,
    access: "write",
    widget: { key: "meal-logged", data: mealDayGoals },
    input: {
      id: uuid.describe("The planned meal's id, from get_meal_plan or plan_meal."),
      at: when.optional().describe("When the meal was actually eaten, when it differs from the plan: local time in the user's time zone or a date."),
      idempotencyKey,
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      const plan = await ownedPlan(input.id);
      if (plan.status === "logged") {
        const meal = plan.loggedEventId ? await getMeal(db, userId, plan.loggedEventId) : null;
        const keyed = input.idempotencyKey ? await findEntryByKey(db, userId, "meal", input.idempotencyKey) : null;
        if (meal && keyed && keyed.id === meal.id) {
          return { saved: true, deduplicated: true, note: "This call was already made with the same idempotencyKey; nothing was written again.", meal: kit.presentMeal(meal, "full"), daySoFar: await kit.dayAfter(meal.date) };
        }
        throw new ToolError(meal ? `This planned meal was already logged (meal ${meal.id}). Use update_meal to change that meal.` : "This planned meal was already logged.");
      }
      const at = input.at !== undefined ? userTime(ctx, input.at) : confirmTime(ctx, plan);
      if (!(await claimPlannedMeal(db, userId, plan.id))) throw new ToolError("This planned meal was just logged by another call. Call get_meal_plan to see it.");
      let mealId: string;
      try {
        const record = await createMeal(db, userId, {
          at, timeZone: ctx.profile.timeZone, name: plan.name, mealType: plan.mealType, note: plan.note, itemised: plan.itemised, savedMealId: plan.savedMealId, items: plan.items,
          idempotencyKey: input.idempotencyKey,
        });
        mealId = record.id;
      } catch (error) {
        await setPlannedMealLogged(db, userId, plan.id, null);
        if (error instanceof DuplicateEntryError) throw new ToolError("A meal was already logged with this idempotencyKey. To confirm this plan, use a new key.");
        throw error;
      }
      await setPlannedMealLogged(db, userId, plan.id, mealId);
      const meal = (await getMeal(db, userId, mealId))!;
      const changeId = await audit(ctx, { tool: "confirm_planned_meal", entityType: "planned_meal", entityId: plan.id, action: "update", before: { status: "planned" }, after: { status: "logged", mealId } });
      return { saved: true, changeId, meal: kit.presentMeal(meal, "full"), daySoFar: await kit.dayAfter(meal.date), ...kit.afterSave(null, meal.items) };
    },
  });

  defineTool(server, ctx, z, {
    name: "update_planned_meal",
    title: "Change a planned meal",
    description:
      "Changes a planned meal's time, meal type, name or note; only the fields given change. Its figures and items stay as planned: to plan something else, plan_meal the new meal and delete_planned_meal this one. " +
      "A plan that was already logged is changed with update_meal on the logged meal instead.",
    access: "write",
    destructive: true,
    input: {
      id: uuid.describe("The planned meal's id, from get_meal_plan or plan_meal."),
      plannedFor: plannedFor.optional(),
      mealType: mealTypeInput.optional(),
      name: z.string().min(1).max(120).optional(),
      note: z.string().min(1).max(500).nullable().optional().describe("A new note, or null to remove it."),
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      const plan = await ownedPlan(input.id);
      if (plan.status === "logged") throw new ToolError(`This plan was already logged${plan.loggedEventId ? ` as meal ${plan.loggedEventId}` : ""}. Use update_meal to change that meal.`);
      const changes: Partial<PlannedMealValues> = compact({ mealType: input.mealType, name: input.name });
      // A date alone clears the time: the plan is then for sometime that day.
      if (input.plannedFor !== undefined) Object.assign(changes, readPlannedFor(ctx, input.plannedFor));
      if (input.note !== undefined) changes.note = input.note;
      if (Object.keys(changes).length === 0) throw new ToolError("Nothing to change: give plannedFor, mealType, name or note.");
      await updatePlannedMeal(db, userId, plan.id, changes);
      const after = (await getPlannedMeal(db, userId, plan.id, ctx.today))!;
      const changeId = await audit(ctx, { tool: "update_planned_meal", entityType: "planned_meal", entityId: plan.id, action: "update", before: recordOf(plan), after: recordOf(after) });
      return { saved: true, changeId, planned: presentPlanned(after) };
    },
  });

  defineTool(server, ctx, z, {
    name: "delete_planned_meal",
    title: "Delete planned meals",
    description: "Removes planned meals from the meal plan. Meals already logged from a plan stay logged: delete those with delete_meal.",
    access: "write",
    destructive: true,
    input: { ids: z.array(uuid).min(1).max(100).describe("The planned meals' ids, from get_meal_plan or plan_meal.") },
    run: async (input) => {
      needNutritionConsent(ctx);
      const plans = await Promise.all([...new Set(input.ids)].map((id) => getPlannedMeal(db, userId, id, ctx.today)));
      const found = plans.filter((plan): plan is PlannedMeal => plan !== null);
      if (found.length === 0) throw new ToolError("None of these ids is a planned meal. Call get_meal_plan to find valid ids.");
      await deletePlannedMeals(db, userId, found.map((plan) => plan.id));
      const changeId = await audit(ctx, { tool: "delete_planned_meal", entityType: "planned_meal_batch", entityId: randomUUID(), action: "delete", before: found.map(recordOf) });
      const notFound = input.ids.filter((id) => !found.some((plan) => plan.id === id));
      return { deleted: found.length, changeId, ...(notFound.length ? { notFound } : {}) };
    },
  });
}

const recordOf = (plan: PlannedMeal): PlannedMealRecord => ({
  id: plan.id, plannedDate: plan.plannedDate, plannedTime: plan.plannedTime, mealType: plan.mealType, name: plan.name, note: plan.note, itemised: plan.itemised,
  savedMealId: plan.savedMealId, items: plan.items, status: plan.status, loggedEventId: plan.loggedEventId, idempotencyKey: plan.idempotencyKey,
});

/** The planned time once it has passed, noon for a past day planned without one, otherwise now. */
function confirmTime(ctx: ToolContext, plan: PlannedMeal) {
  if (plan.plannedTime) {
    const planned = parseUserTime(`${plan.plannedDate}T${plan.plannedTime}`, ctx.profile.timeZone);
    if (planned && planned.instant.getTime() <= Date.now()) return planned;
  } else if (plan.plannedDate < ctx.today) {
    return parseUserTime(plan.plannedDate, ctx.profile.timeZone)!;
  }
  return userTime(ctx, undefined);
}

/** Undo for meal-plan changes. Returns false for a change of another kind. */
export async function revertMealPlan(ctx: ToolContext, change: typeof AuditLog.$inferSelect): Promise<boolean> {
  const { db, userId } = ctx;
  /* eslint-disable @typescript-eslint/no-explicit-any -- before/after are JSON snapshots written by the tools above */
  const before = change.before as any;
  const after = change.after as any;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  if (change.entityType === "planned_meal_batch") {
    if (change.action === "create") {
      // Plans logged since stay: their meals exist, and undoing the meal is a separate change.
      const open = (await Promise.all((after.ids as string[]).map((id) => getPlannedMeal(db, userId, id, ctx.today)))).filter((plan) => plan?.status === "planned");
      await deletePlannedMeals(db, userId, open.map((plan) => plan!.id));
    } else {
      for (const record of before as PlannedMealRecord[]) await putPlannedMeal(db, userId, record);
    }
    return true;
  }
  if (change.entityType !== "planned_meal") return false;
  if (after?.mealId) {
    // Undoing a confirm takes the logged meal away again, unless it was changed since.
    const [later] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.userId, userId), eq(auditLog.entityType, "meal"), eq(auditLog.entityId, after.mealId as string), gt(auditLog.id, change.id), isNull(auditLog.undoneAt)))
      .orderBy(desc(auditLog.id))
      .limit(1);
    if (later) throw new ToolError(`The meal logged from this plan was changed since (change ${later.id}). Undo that change first, or remove the meal with delete_meal.`);
    await setNutritionEventDeleted(db, userId, after.mealId as string, true);
    await setPlannedMealLogged(db, userId, change.entityId, null);
    return true;
  }
  await putPlannedMeal(db, userId, before as PlannedMealRecord);
  return true;
}
