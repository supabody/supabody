/**
 * In-chat widgets (MCP Apps): what the server and the widget bundles agree on.
 *
 * A widget is one self-contained HTML document built by `packages/widgets` and served
 * by the MCP server as a `ui://` resource. A tool names its widget in its metadata;
 * the host shows the widget and hands it the tool's result. The widget draws from that
 * result and nothing else. The one exception is `meal-import`, which also reads a file
 * the user picks on their device and sends its meals through the host's tool calls.
 *
 * To add a widget: add its key and entry here, add `src/widgets/<key>/main.tsx` in
 * `packages/widgets` (the build makes one bundle per key listed here), and name it on
 * the tool with `widget: { key }` in `defineTool`.
 */
export const WIDGET_KEYS = ["nutrition-summary", "meal-logged", "goal-progress", "nutrition-trends", "weight-trend", "nutrition-digest", "meal-import", "meal-plan"] as const;
export type WidgetKey = (typeof WIDGET_KEYS)[number];

/** The MIME type the MCP Apps specification (2026-01-26) gives a UI resource. */
export const WIDGET_MIME_TYPE = "text/html;profile=mcp-app";
/** Version of the MCP Apps protocol the widgets speak to the host. */
export const WIDGET_PROTOCOL_VERSION = "2026-01-26";

export const widgetUri = (key: WidgetKey): string => `ui://supabody/${key}.html`;

export const WIDGETS: Record<WidgetKey, { title: string; description: string }> = {
  "nutrition-summary": { title: "Nutrition summary", description: "Nutrient totals of one day, or the average per day and the days of a range, beside the user's goals. Shown with get_nutrition_summary." },
  "meal-logged": { title: "Meal logged", description: "The meal that was just logged or corrected and the day's totals so far. Shown with log_meal, update_meal and confirm_planned_meal." },
  "goal-progress": { title: "Goal progress", description: "One day against the user's nutrition targets and limits, with the latest body weight. Shown with get_goal_progress." },
  "nutrition-trends": { title: "Nutrition trends", description: "A nutrient per day over the last 7, 14 or 30 days, and averages per week, month, quarter or year. Shown with get_nutrition_trends." },
  "weight-trend": { title: "Weight trend", description: "Body weight readings and the smoothed trend over a chosen range. Shown with get_weight_trend." },
  "meal-import": { title: "Food diary import", description: "Reads a food diary CSV from another app in the browser, shows how it was understood and what is new, and imports it when the user confirms. Shown with start_meal_import and preview_meal_import." },
  "meal-plan": { title: "Meal plan", description: "Planned meals by day, missed ones marked, and each day's projection: what is logged plus what is planned, beside the user's goals. Shown with get_meal_plan and plan_meal." },
  "nutrition-digest": { title: "Nutrition digest", description: "A recap of one day, the last 7 days or the last 30 days of eating and drinking. Shown with get_nutrition_digest." },
};

/**
 * Key in a tool result's `_meta` under which the server hands a widget what it needs
 * beyond the structured result. `_meta` reaches the widget and not the model.
 * A host may drop it, so everything in it is optional to the widget.
 */
export const WIDGET_META_KEY = "supabody.com/widget";

export interface WidgetResultMeta {
  v: 1;
  widget: WidgetKey;
  /** The user asked for widgets to open with their details shown. */
  expanded: boolean;
  /** The unit the user wants body weight shown in; results are in kg. */
  weightUnit: "kg" | "lb";
  /** Widget-only data, by widget. */
  data?: Record<string, unknown>;
}

/**
 * What the food-diary importer is told about the user, by start_meal_import in its result
 * and by preview_meal_import beside its result. Without it (a host may drop it) the
 * importer leaves alcohol out and lets the server refuse what is not allowed.
 */
export interface MealImportSetup {
  /** Set when meals cannot be saved on this connection: the message import_meals would give. */
  blocked: string | null;
  /** Alcohol figures are read from a file only while the user tracks alcohol. */
  alcoholTracking: boolean;
  /** The zone times of day in a file are read in when the file names none. */
  timeZone: string;
}
