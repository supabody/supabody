import type { ConsentCategory, Profile, WidgetKey } from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { readConsents } from "../api/consents.js";
import { readProfile } from "../api/profile.js";
import type { McpGrant } from "../auth/index.js";
import type { Db } from "../db/client.js";
import { auditLog } from "../db/schema/index.js";
import { reportError } from "../errors.js";
import { garminAttribution } from "../read/attribution.js";
import { localDateInZone } from "../ingest/time.js";
import type { Planning } from "../planning/push.js";
import { type ToolWidget, type WidgetStore, widgetResultMeta, widgetToolMeta } from "./widgets.js";

/** Everything a tool needs to act for one user on one request. */
export interface ToolContext {
  db: Db;
  userId: string;
  /** The assistant application making the call. */
  clientId: string;
  scopes: ReadonlySet<string>;
  profile: Profile;
  consents: ReadonlySet<ConsentCategory>;
  /** Today's date in the user's time zone. */
  today: string;
  /** Sends planned workouts to providers; absent where no providers are wired up. */
  planning?: Planning | undefined;
  /** The built in-chat widgets; absent where none are served. */
  widgets?: WidgetStore | undefined;
  /** The server's public address, for links to served files such as exercise pictures. */
  publicUrl?: string | undefined;
}

export async function createToolContext(db: Db, grant: McpGrant): Promise<ToolContext> {
  const [profile, consents] = await Promise.all([readProfile(db, grant.userId), readConsents(db, grant.userId)]);
  return {
    db,
    userId: grant.userId,
    clientId: grant.clientId,
    scopes: grant.scopes,
    profile,
    consents: new Set(consents.filter((consent) => consent.granted).map((consent) => consent.category)),
    today: localDateInZone(new Date(), profile.timeZone),
  };
}

/** An error whose message is meant for the assistant: it says what went wrong and what to do next. */
export class ToolError extends Error {}

/** What a write tool answers on a connection that may only read. */
export const READ_ONLY_CONNECTION = "This connection is read-only. To change data, the user needs to reconnect Supabody and allow changes.";

export interface ToolDefinition<Shape extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  /** read = needs data:read only. write = changes data, needs data:write. */
  access: "read" | "write";
  /** For write tools: true when the change removes or overwrites something. */
  destructive?: boolean;
  /** True when the tool asks services outside Supabody (food databases, for example). */
  openWorld?: boolean;
  /** The in-chat widget shown with this tool's result, for users who have widgets on (see mcp/widgets.ts). */
  widget?: ToolWidget;
  /** For a tool that shows no widget itself but is called from one: that widget. A write tool also has to be listed in WIDGET_WRITE_TOOLS (mcp/widgets.ts). */
  calledFromWidget?: WidgetKey;
  input: Shape;
  /** The shape of the result, published as the tool's outputSchema. Fields not listed are allowed. */
  output?: z.ZodRawShape;
  run: (input: z.infer<z.ZodObject<Shape>>, ctx: ToolContext) => Promise<unknown>;
}

/**
 * Registers a tool with the checks every tool shares: the user's standing consent
 * to assistant access, the token's scope, and uniform result and error shapes.
 */
export function defineTool<Shape extends z.ZodRawShape>(server: McpServer, ctx: ToolContext, z_: typeof z, def: ToolDefinition<Shape>): void {
  server.registerTool(
    def.name,
    {
      title: def.title,
      description: def.description,
      inputSchema: z_.object(def.input),
      ...(def.output ? { outputSchema: z_.looseObject(def.output) } : {}),
      annotations: {
        title: def.title,
        readOnlyHint: def.access === "read",
        destructiveHint: def.access === "write" && (def.destructive ?? false),
        idempotentHint: def.access === "read",
        openWorldHint: def.openWorld ?? false,
      },
      // ChatGPT reads which permission a tool needs from here, to ask for sign-in at the right moment.
      _meta: { securitySchemes: [{ type: "oauth2", scopes: [def.access === "write" ? "data:write" : "data:read"] }], ...widgetToolMeta(ctx, def.widget, def.access, { name: def.name, calledFrom: def.calledFromWidget }) },
    },
    (async (input: z.infer<z.ZodObject<Shape>>) => {
      try {
        if (!ctx.consents.has("assistant_access")) {
          throw new ToolError(
            "AI assistant access is switched off in the user's Supabody privacy settings. Ask them to open Supabody, go to Privacy and data, and switch on \"AI assistant access\".",
          );
        }
        if (def.access === "write" && !ctx.scopes.has("data:write")) {
          throw new ToolError(READ_ONLY_CONNECTION);
        }
        const result = (await def.run(input, ctx)) as Record<string, unknown>;
        if (def.access === "read" && result && typeof result === "object" && !Array.isArray(result)) {
          const attribution = await garminAttribution(ctx);
          if (attribution) result.garminAttribution = attribution;
        }
        const meta = await widgetResultMeta(ctx, def.widget, result);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result, ...(meta ? { _meta: meta } : {}) };
      } catch (error) {
        if (error instanceof ToolError) return { isError: true, content: [{ type: "text" as const, text: error.message }] };
        console.error(`[mcp] ${def.name} failed`, error);
        reportError(error, { route: `mcp ${def.name}` });
        return { isError: true, content: [{ type: "text" as const, text: "Supabody hit an internal error running this tool. Try again; if it keeps failing, tell the user." }] };
      }
    }) as never,
  );
}

/** Records a change made by the assistant so it can be listed and undone. Returns the change id. */
export async function audit(
  ctx: ToolContext,
  change: { tool: string; entityType: string; entityId: string; action: "create" | "update" | "delete"; before?: unknown; after?: unknown },
): Promise<number> {
  const [row] = await ctx.db
    .insert(auditLog)
    .values({
      userId: ctx.userId,
      actor: ctx.clientId,
      tool: change.tool,
      entityType: change.entityType,
      entityId: change.entityId,
      action: change.action,
      before: change.before ?? null,
      after: change.after ?? null,
    })
    .returning({ id: auditLog.id });
  return row!.id;
}

/** Checks a from/to pair of local dates and applies a default window ending today. */
export function dateRange(ctx: ToolContext, from: string | undefined, to: string | undefined, defaultDays: number, maxDays: number) {
  const end = to ?? ctx.today;
  const start = from ?? new Date(Date.parse(`${end}T00:00:00Z`) - (defaultDays - 1) * 86_400_000).toISOString().slice(0, 10);
  if (start > end) throw new ToolError(`"from" (${start}) is after "to" (${end}).`);
  const days = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > maxDays) throw new ToolError(`That range covers ${days} days; this tool returns at most ${maxDays} days per call. Ask for a shorter range or several ranges.`);
  return { from: start, to: end };
}
