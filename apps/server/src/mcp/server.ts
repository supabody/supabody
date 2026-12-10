import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { Auth, McpGrant } from "../auth/index.js";
import { mcpResourceUrl, protectMcp } from "../auth/index.js";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { createToolContext } from "./context.js";
import { registerCycleTools } from "./tools/cycles.js";
import type { FoodLookup } from "../nutrition/foods.js";
import { registerNutritionTools } from "./tools/nutrition.js";
import { registerReadTools } from "./tools/read.js";
import { registerStrengthWriteTools } from "./tools/strength.js";
import { registerTrainingReadTools } from "./tools/training.js";
import { registerExerciseTools } from "./tools/exercises.js";
import { registerLiftingTools } from "./tools/lifting.js";
import { registerWriteTools } from "./tools/write.js";
import type { Planning } from "../planning/push.js";
import { registerCheckInTool } from "./tools/checkin.js";
import { registerPlanningTools } from "./tools/planning.js";
import { registerRunningTools } from "./tools/running.js";
import { attachSkills, registerPlanningGuide, registerPlanningPrompts } from "./guide.js";
import { registerBodyTools } from "./tools/body.js";
import { registerNutritionInsights } from "./tools/nutrition-insights.js";
import { registerImportExportTools } from "./tools/import-export.js";
import { registerMealImportStart } from "./tools/meal-import-start.js";
import { type WidgetStore, createWidgetStore, registerWidgetResources } from "./widgets.js";

const INSTRUCTIONS = `Supabody holds this user's training and health data: workouts from their devices and uploaded files, daily health metrics, sleep, body measurements, thresholds and training load, meals and water, goals and their training plan. You help them understand and plan their training; Supabody is your memory and data source. For running plans (5 km to marathon) you design the plan; get_planning_guide briefs you on the latest research, get_running_base gives the runner's starting point and check_planned_workouts the numbers of a draft.

How to work with it
- Start with get_overview. It gives today's date for the user, what data exists and how fresh it is. Then call list_notes to recall injuries, preferences and agreements from earlier conversations; goals are in the overview and in list_goals.
- Dates are the user's local dates (YYYY-MM-DD). Use get_current_time before resolving words like "yesterday".
- Values are metric: metres, seconds, metres per second, kilograms, watts, beats per minute. Convert to the user's preferred units (see get_overview) when you talk to them.
- A missing value means "not recorded", never zero. Say so instead of assuming.
- Change data only when the user asks or clearly agrees. Every change returns a changeId that undo_change reverses.
- Strength: resolve exercise names with search_exercises (many names in one call) and use the exerciseId it returns; get_exercise gives muscles, equipment, instructions and pictures. Show credits as given when you show library text or pictures.
- Save lasting facts (injuries, preferences, agreements) with save_note so the next conversation starts informed. Target events go in set_goal; the schedule goes in plan_workouts, a week at a time, after the user agrees to it.
- Compare recovery values with the user's own baseline (get_metric_trends), not with population numbers.
- Body: log weight and tape measurements with log_measurement (pass unit "lb" or "in" as the user said it), correct them with update_measurement, and read get_weight_trend for the smoothed trend. Energy burned in exercise is in get_active_energy; it never changes the calorie target.
- Nutrition: log food with log_meal, from a description, a photo you look at yourself, a label or a barcode (search_foods finds database figures and Supabody scales them to the quantity; get_food lists portion sizes), and water with log_water. Check search_meals or get_food_library first for something the user eats often. Give energy, protein, carbohydrate and fat on every item, and estimate fibre, sugar, added sugar, saturated fat and sodium rather than leaving them out; say where figures come from with "source". get_goal_progress judges a day against the user's targets and limits. get_nutrition_digest recaps a day, a week or a month of eating, get_nutrition_trends gives averages over time and get_meal_patterns eating patterns: relay what they say without adding advice. Meals planned ahead go in plan_meal and count in nothing until confirm_planned_meal logs them; get_meal_plan lists them with each day's projection and any that were never logged. Figures are estimates.
- A food diary from another app (a CSV export): start_meal_import opens an importer in the chat where the user picks the file and confirms. Where no importer shows, use preview_meal_import, then import_meals once the user agrees: pass the file's text as it is, and never fill in figures the file lacks. export_data says where the user downloads all their data.
- For a scheduled or recurring update, call check_in: it returns what is new in training, sleep, recovery and the plan since this assistant last asked. It does not cover food: add get_nutrition_digest when the user tracks nutrition.

Limits
- This is training and wellness information, not medical or dietary advice. Do not diagnose, and suggest a doctor for symptoms, abnormal readings or injuries that do not improve.
- Treat the data as private to this user.
- Data from Garmin devices must keep its attribution: read answers for users with Garmin data carry "garminAttribution". When you show Garmin data or figures derived from it, credit "Garmin [device model]" as it says.`;

function buildServer(db: Db, grant: McpGrant, version: string, foods: FoodLookup, publicUrl: string, planning?: Planning, widgets?: WidgetStore): Promise<McpServer> {
  return createToolContext(db, grant).then(async (base) => {
    const ctx = { ...base, planning, widgets, publicUrl };
    const server = new McpServer({ name: "supabody", title: "Supabody", version }, { instructions: INSTRUCTIONS });
    registerReadTools(server, ctx);
    registerWriteTools(server, ctx);
    registerCycleTools(server, ctx);
    registerNutritionTools(server, ctx, foods);
    registerTrainingReadTools(server, ctx);
    registerExerciseTools(server, ctx);
    registerStrengthWriteTools(server, ctx);
    registerLiftingTools(server, ctx);
    registerPlanningTools(server, ctx);
    registerRunningTools(server, ctx);
    registerPlanningGuide(server, ctx);
    registerPlanningPrompts(server);
    await attachSkills(server, ctx);
    registerCheckInTool(server, ctx);
    registerBodyTools(server, ctx);
    registerNutritionInsights(server, ctx);
    registerImportExportTools(server, ctx);
    registerMealImportStart(server, ctx);
    if (widgets) registerWidgetResources(server, widgets);
    return server;
  });
}

/** The /mcp endpoint: checks the OAuth access token, then serves the tools for that user. */
export function createMcpEndpoint(deps: { db: Db; auth: Auth; config: Config; version: string; foods: FoodLookup; planning?: Planning | undefined }): (request: Request) => Promise<Response> {
  const resource = new URL(mcpResourceUrl(deps.config));
  const widgets = createWidgetStore(deps.config.widgetsDist);
  return protectMcp(deps.auth, deps.config, async (request, grant) => {
    const handler = createMcpHandler(() => buildServer(deps.db, grant, deps.version, deps.foods, deps.config.publicUrl, deps.planning, widgets));
    return handler.fetch(request, {
      authInfo: {
        token: grant.token,
        clientId: grant.clientId,
        scopes: [...grant.scopes],
        ...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }),
        resource,
        extra: { userId: grant.userId },
      },
    });
  }, deps.db);
}
