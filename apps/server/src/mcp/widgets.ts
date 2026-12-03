import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { WIDGETS, WIDGET_KEYS, WIDGET_META_KEY, WIDGET_MIME_TYPE, type WidgetKey, type WidgetResultMeta, preferredWeightUnit, widgetUri } from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { type TrendRange, getWeightTrend, presentWeightTrend } from "../read/body.js";
import { getGoalProgress } from "../read/nutrition-progress.js";
import { targetWeightKg } from "../read/target-weight.js";
import type { ToolContext } from "./context.js";

/**
 * In-chat widgets (MCP Apps). The bundles are built by `packages/widgets`; this module
 * serves them as `ui://` resources and writes the metadata that ties a tool to its widget.
 * The same metadata serves Claude and other MCP Apps hosts (`_meta.ui`) and ChatGPT
 * (which also reads the `openai/...` names).
 *
 * A widget is a view of a tool result. It holds no data path of its own: what it shows
 * is the tool's structured result plus, where the result alone is not enough to draw
 * from, widget-only data in the result's `_meta` (see `WIDGET_META_KEY`).
 *
 * One widget does more: the food-diary importer (`meal-import`) reads a file the user
 * picks and calls preview_meal_import and import_meals through the host. Those are
 * ordinary tool calls with every check a tool call has; see WIDGET_WRITE_TOOLS.
 */

export interface ToolWidget {
  key: WidgetKey;
  /** Default "model": only the assistant may call the tool. "model_and_widget" lets the widget read it again through the host (read tools only). */
  callableBy?: "model" | "model_and_widget";
  /** Data for the widget beyond the structured result; computed only when the widget is shown. */
  data?: (result: Record<string, unknown>, ctx: ToolContext) => Promise<Record<string, unknown> | undefined>;
}

export interface WidgetStore {
  has(key: WidgetKey): boolean;
  read(key: WidgetKey): string;
}

/** Finds the built bundles. A widget whose bundle is missing is not offered, and its tools stay text-only. */
export function createWidgetStore(dir: string | undefined): WidgetStore {
  // In development the bundles sit beside the source once `pnpm --filter @supabody/widgets build` has run.
  const root = dir ?? path.resolve(process.cwd(), "../../packages/widgets/dist");
  const file = (key: WidgetKey) => path.join(root, `${key}.html`);
  const found = new Set(WIDGET_KEYS.filter((key) => existsSync(file(key))));
  if (dir !== undefined && found.size < WIDGET_KEYS.length) {
    console.warn(`[widgets] ${WIDGET_KEYS.filter((key) => !found.has(key)).join(", ")} not found in ${root}; those widgets are off.`);
  }
  const cache = new Map<WidgetKey, string>();
  return {
    has: (key) => found.has(key),
    read: (key) => {
      let html = cache.get(key);
      if (html === undefined) {
        html = readFileSync(file(key), "utf8");
        cache.set(key, html);
      }
      return html;
    },
  };
}

/** True when this user gets the widget with the tool's result. */
export function widgetShown(ctx: ToolContext, key: WidgetKey): boolean {
  return ctx.profile.widgetsEnabled && (ctx.widgets?.has(key) ?? false);
}

/**
 * The only tools that change data and may still be called from a widget. Every other
 * write tool stays with the assistant, whatever its definition asks for.
 *
 * import_meals is here because the food-diary importer reads the user's file in the
 * browser and sends the meals itself, so the rows never pass through the model. The
 * call is an ordinary tool call: `defineTool` still checks assistant access and the
 * data:write scope, the tool checks nutrition storage consent, records the change and
 * can be undone, and a re-sent call writes nothing twice. The widget starts it only
 * when the user presses its import button. Think twice before adding a name: a widget
 * runs in the user's chat, and what it may call it may call without the model.
 */
export const WIDGET_WRITE_TOOLS: ReadonlySet<string> = new Set(["import_meals"]);

/**
 * The tool's `_meta` entries for widgets: which widget shows its result, and who may
 * call it. `tool.calledFrom` names the widget that calls a tool which shows none itself.
 *
 * Who may call is always stated. MCP Apps hosts treat a tool that says nothing as open
 * to widgets as well as to the model, so silence would let a widget call anything.
 */
export function widgetToolMeta(ctx: ToolContext, widget: ToolWidget | undefined, access: "read" | "write", tool?: { name: string; calledFrom?: WidgetKey | undefined }): Record<string, unknown> {
  const shown = widget !== undefined && widgetShown(ctx, widget.key);
  const asked = (shown && widget.callableBy === "model_and_widget") || (tool?.calledFrom !== undefined && widgetShown(ctx, tool.calledFrom));
  // A widget never gets to call a tool that changes data, except the ones listed above.
  const fromWidget = asked && (access === "read" || WIDGET_WRITE_TOOLS.has(tool?.name ?? ""));
  const visibility = fromWidget ? ["model", "app"] : ["model"];
  if (!shown) return { ui: { visibility }, ...(fromWidget ? { "openai/widgetAccessible": true } : {}) };
  const uri = widgetUri(widget.key);
  return {
    ui: { resourceUri: uri, visibility },
    "openai/outputTemplate": uri,
    "openai/widgetAccessible": fromWidget,
  };
}

/** The result's `_meta` for the widget; undefined when the widget is not shown. */
export async function widgetResultMeta(ctx: ToolContext, widget: ToolWidget | undefined, result: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  if (!widget || !widgetShown(ctx, widget.key)) return undefined;
  let data: Record<string, unknown> | undefined;
  try {
    data = await widget.data?.(result, ctx);
  } catch (error) {
    // The tool succeeded; the widget draws from the result alone.
    console.error(`[widgets] extra data for ${widget.key} failed`, error);
  }
  const meta: WidgetResultMeta = { v: 1, widget: widget.key, expanded: ctx.profile.widgetsExpanded, weightUnit: preferredWeightUnit(ctx.profile), ...(data ? { data } : {}) };
  return { [WIDGET_META_KEY]: meta };
}

/**
 * The strictest content policy the hosts take: no network at all. Scripts and styles are
 * inline in the document, so nothing is fetched; the empty lists say so explicitly.
 */
const NO_NETWORK = { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] };

/** Offers every built widget as a `ui://` resource. The documents hold no user data, so they are the same for everyone. */
export function registerWidgetResources(server: McpServer, store: WidgetStore): void {
  for (const key of WIDGET_KEYS) {
    if (!store.has(key)) continue;
    const { title, description } = WIDGETS[key];
    server.registerResource(`widget-${key}`, widgetUri(key), { title, description, mimeType: WIDGET_MIME_TYPE }, async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: WIDGET_MIME_TYPE,
          text: store.read(key),
          _meta: {
            ui: { prefersBorder: true, csp: NO_NETWORK },
            "openai/widgetPrefersBorder": true,
            "openai/widgetCSP": { connect_domains: [], resource_domains: [] },
            "openai/widgetDescription": description,
          },
        },
      ],
    }));
  }
}

/* ---------- widget-only data ---------- */

/** For the meal card: the day the meal belongs to, judged against the goals of that day. */
export async function mealDayGoals(result: Record<string, unknown>, ctx: ToolContext): Promise<Record<string, unknown> | undefined> {
  const date = (result.daySoFar as { date?: unknown } | undefined)?.date;
  if (typeof date !== "string") return undefined;
  const progress = await getGoalProgress(ctx.db, ctx.userId, date, { alcohol: ctx.profile.alcoholTracking });
  if (!progress.goals) return undefined;
  return {
    goalProgress: Object.fromEntries(
      progress.lines.map((line) => [
        line.key,
        {
          kind: line.kind, goal: line.goal, status: line.status,
          ...(line.actual === null ? {} : { actual: line.actual }),
          ...(line.remaining === undefined ? {} : { remaining: line.remaining }),
          ...(line.over === undefined ? {} : { over: line.over }),
          ...(line.counted === undefined ? {} : { countedActiveKcal: line.counted }),
          ...(line.incomplete ? { actualIsIncomplete: true } : {}),
        },
      ]),
    ),
  };
}

/** For the weight chart: the series, when the assistant did not ask for it in the result itself. */
export async function weightSeries(result: Record<string, unknown>, ctx: ToolContext): Promise<Record<string, unknown> | undefined> {
  if (Array.isArray(result.series) || result.latest === null) return undefined;
  const range = result.range as TrendRange;
  const to = result.to as string;
  const trend = await getWeightTrend(ctx.db, ctx.userId, { range, to, targetKg: await targetWeightKg(ctx.db, ctx.userId, to) });
  const view = presentWeightTrend(trend, range, true);
  return { seriesBy: view.seriesBy, series: view.series };
}
