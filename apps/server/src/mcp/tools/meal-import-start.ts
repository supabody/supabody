import { IMPORT_APP_NAMES, type MealImportSetup } from "@dynadash/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { READ_ONLY_CONNECTION, type ToolContext, ToolError, defineTool } from "../context.js";
import { widgetShown } from "../widgets.js";
import { needNutritionConsent } from "./nutrition-shared.js";

/**
 * Opens the food-diary importer, a widget in the chat. The user picks the file on their
 * own device; the widget reads it in the browser, shows how it was understood, checks it
 * against what is stored (preview_meal_import) and, when the user presses its import
 * button, sends the meals itself (import_meals). The rows never pass through the model.
 *
 * This tool only opens it. It reads nothing but the user's settings and saves nothing.
 */

/** What the importer has to know about the user. `blocked` carries the words import_meals itself would answer with. */
export function mealImportSetup(ctx: ToolContext): MealImportSetup {
  let blocked: string | null = null;
  if (!ctx.scopes.has("data:write")) blocked = READ_ONLY_CONNECTION;
  else {
    try {
      needNutritionConsent(ctx);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      blocked = error.message;
    }
  }
  return { blocked, alcoholTracking: ctx.profile.alcoholTracking, timeZone: ctx.profile.timeZone };
}

export function registerMealImportStart(server: McpServer, ctx: ToolContext): void {
  defineTool(server, ctx, z, {
    name: "start_meal_import",
    title: "Open the food diary importer",
    description:
      `Opens an importer in the chat for a user who has a food diary file from another app (${Object.values(IMPORT_APP_NAMES).slice(0, 4).join(", ")} or any CSV export) on their device. ` +
      "The user chooses the file there; it is read in their browser, so the rows do not pass through you and cannot be mistyped. The importer shows how the columns, dates and energy were read, lets the user correct them, shows what is new and what is already in Dynadash, and saves only when the user presses its import button. " +
      "Use it when the user wants to bring their history over and has the file. Takes no arguments, reads no file and saves nothing itself. " +
      "Use preview_meal_import and import_meals instead when the text of the file is already in the conversation, or when the result says the importer is not shown. " +
      "While alcohol tracking is off the importer leaves a file's alcohol column out; if the user wants those figures, switch tracking on with set_alcohol_tracking first.",
    access: "read",
    widget: { key: "meal-import" },
    input: {},
    run: async () => {
      const setup = mealImportSetup(ctx);
      const shown = widgetShown(ctx, "meal-import");
      const utc = setup.timeZone === "UTC" ? ["The user's time zone in Dynadash is UTC. If they do not live on UTC, times of day from the file will be stored against the wrong zone (the dates stay right). They can set their time zone in Dynadash under Settings → Profile before importing."] : [];
      if (setup.blocked) {
        return { importer: "blocked", setup, notes: [setup.blocked], next: "Nothing can be imported on this connection until that is changed. Tell the user what to change." };
      }
      if (!shown) {
        return {
          importer: "not_shown",
          setup,
          notes: utc,
          next: "In-chat widgets are switched off for this user (set_preferences switches them on, for new conversations), so there is no importer to show. Ask the user to paste the text of the file and use preview_meal_import, then import_meals.",
        };
      }
      return {
        importer: "open",
        setup,
        notes: utc,
        next: "Tell the user to choose their file in the importer shown with this answer; nothing is saved until they confirm there. The importer reports the outcome when it is done. If the user sees no importer in this assistant, ask them to paste the text of the file and use preview_meal_import.",
      };
    },
  });
}
