import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCycles } from "../../read/cycles.js";
import { type ToolContext, ToolError, dateRange, defineTool } from "../context.js";

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export function registerCycleTools(server: McpServer, ctx: ToolContext): void {
  defineTool(server, ctx, z, {
    name: "list_menstrual_cycles",
    title: "List menstrual cycles",
    description:
      "Returns the user's menstrual cycles as recorded by their device or app (currently Garmin): the date each cycle started, the period length, the cycle length in days and the source. " +
      "lengthDays is null for the cycle still running; expectedLengthDays is the source's own estimate. Only cycles the user recorded are returned, no forecasts. " +
      "Use it only when the user asks about their cycle or wants training considered alongside it. This is tracking information, not medical advice.",
    access: "read",
    input: {
      from: localDate.optional().describe("First start date to include (YYYY-MM-DD). Defaults to 180 days before `to`."),
      to: localDate.optional().describe("Last start date to include (YYYY-MM-DD). Defaults to today in the user's time zone."),
    },
    run: async (input) => {
      if (!ctx.consents.has("reproductive_health")) {
        throw new ToolError('Dynadash does not store cycle tracking for this user. If they want it, ask them to open Dynadash, go to Privacy and data, and switch on "Cycle tracking". Data then arrives with the next sync.');
      }
      const range = dateRange(ctx, input.from, input.to, 180, 800);
      const cycles = await listCycles(ctx.db, ctx.userId, range.from, range.to);
      return { ...range, cycles };
    },
  });
}
