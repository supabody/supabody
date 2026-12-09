import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, type SkillReadResult, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";
import { type SkillFileMap, readSkillFiles, skillBody } from "../plugins/skills.js";
import { type ToolContext, ToolError, defineTool } from "./context.js";

/**
 * The running-plan know-how served three ways besides the plugins, for
 * assistants that do not install them: a get_planning_guide tool (every host
 * that calls tools), the MCP Skills extension (hosts that load skills from a
 * server) and prompts (shortcuts in hosts that show them). All read the same
 * files in plugins/src/skills.
 */
const GUIDE_SKILL = "running-plan";
export const GUIDE_TOPICS = ["evidence", "workouts", "special_cases", "race_week", "sources"] as const;
const topicFile = (topic: (typeof GUIDE_TOPICS)[number]) => `${GUIDE_SKILL}/references/${topic.replaceAll("_", "-")}.md`;

const ACCESS_OFF = "AI assistant access is switched off in the user's Supabody privacy settings. Ask them to open Supabody, go to Privacy and data, and switch on \"AI assistant access\".";

/** The first heading and first sentence of a reference file: what get_planning_guide lists for it. */
function summary(markdown: string): string {
  const lines = markdown.split("\n").map((line) => line.trim()).filter(Boolean);
  const title = lines.find((line) => line.startsWith("# "))?.slice(2) ?? "";
  const first = lines.find((line) => !line.startsWith("#")) ?? "";
  return `${title}${first ? `: ${first.split(/(?<=\.)\s/)[0]}` : ""}`;
}

export function registerPlanningGuide(server: McpServer, ctx: ToolContext, files: SkillFileMap = readSkillFiles()): void {
  defineTool(server, ctx, z, {
    name: "get_planning_guide",
    title: "Get the running-plan briefing",
    description:
      "Returns Supabody's briefing for designing running plans from 5 km to the marathon: current research on recreational runners with the strength of each finding, the Supabody tools for the runner's data and the plan, and what to learn from the user. It informs your own design; it is not a template. " +
      "Without arguments: the briefing and the evidence in one text, plus the list of topics. Topics: evidence (findings by question, graded, and beliefs the evidence does not support), workouts (how to write sessions as Supabody steps and targets), " +
      "special_cases (screening, new runners, comebacks, older runners, women's health, little time, illness, pain), race_week (the last days, pacing and fuelling) and sources (the studies). The same text as the running-plan skill of the Supabody plugins.",
    access: "read",
    input: {
      topic: z.enum(GUIDE_TOPICS).optional().describe("One part of the guide. Leave out for the briefing and the evidence."),
    },
    output: { topic: z.string(), text: z.string() },
    run: async ({ topic }) => {
      if (topic) {
        const text = files.get(topicFile(topic));
        if (!text) throw new ToolError(`The guide has no topic "${topic}". Call get_planning_guide without a topic for the list.`);
        return { topic, text };
      }
      const briefing = files.get(`${GUIDE_SKILL}/SKILL.md`);
      if (!briefing) throw new ToolError("The running-plan guide is missing on this server.");
      return {
        topic: "briefing",
        text: [skillBody(briefing), files.get(topicFile("evidence")) ?? ""].filter(Boolean).join("\n\n---\n\n"),
        topics: GUIDE_TOPICS.flatMap((name) => {
          const text = files.get(topicFile(name));
          return text ? [{ topic: name, about: summary(text) }] : [];
        }),
      };
    },
  });
}

/** Builds the skill entries (digests and sizes) once; they only change with a new release. */
let entries: Promise<Skill[]> | null = null;
function skillEntries(files: SkillFileMap): Promise<Skill[]> {
  if (!entries) {
    const bySkill = new Map<string, Record<string, string>>();
    for (const [file, content] of files) {
      const [skill, ...rest] = file.split("/");
      const record = bySkill.get(skill!) ?? {};
      record[rest.join("/")] = content;
      bySkill.set(skill!, record);
    }
    // A skill that fails the extension's checks is left out with a warning rather than taking the others down; plugins.test.ts checks them all.
    entries = Promise.allSettled([...bySkill].filter(([, record]) => record["SKILL.md"]).map(([skill, record]) => skillEntry(skill, record))).then((results) =>
      results.flatMap((result) => {
        if (result.status === "fulfilled") return [result.value];
        console.warn("[skills] left out:", result.reason instanceof Error ? result.reason.message : result.reason);
        return [];
      }),
    );
  }
  return entries;
}

/** Serves the skills over the MCP Skills extension (skills/list, skills/get, skill:// files). */
export async function attachSkills(server: McpServer, ctx: ToolContext, files: SkillFileMap = readSkillFiles()): Promise<void> {
  const list = await skillEntries(files);
  const allowed = () => ctx.consents.has("assistant_access");
  const source: SkillSource = {
    list: async () => ({ skills: allowed() ? list : [] }),
    get: async (uri) => (allowed() ? list.find((skill) => skill.uri === uri) : undefined),
    read: async (uri): Promise<SkillReadResult | undefined> => {
      if (!allowed()) throw new Error(ACCESS_OFF);
      const match = /^skill:\/\/(.+)$/.exec(uri);
      const text = match ? files.get(match[1]!) : undefined;
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },
  };
  new SkillsExtension({ source, onWarning: (warning) => console.warn(`[skills] ${warning.path}: ${warning.message}`) }).attach(server);
}

/** Shortcuts that start a planning conversation; hosts show them in their prompt menus. */
export function registerPlanningPrompts(server: McpServer): void {
  server.registerPrompt(
    "plan_race",
    {
      title: "Plan for a race",
      description: "Start a training plan towards a running race, from 5 km to the marathon, built on the user's own data.",
      argsSchema: z.object({
        race: z.string().describe("The race: name or distance, e.g. \"Berlin Marathon\" or \"10 km\"."),
        date: z.string().describe("Race day, YYYY-MM-DD."),
        goal: z.string().optional().describe("A target time or simply \"finish\"."),
      }),
    },
    ({ race, date, goal }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `I want a training plan for ${race} on ${date}${goal ? ` (goal: ${goal})` : ""}. ` +
              "Use my Supabody data: start with get_running_base and get_planning_guide, ask me what you need to know about me and my week, " +
              "design the plan, show it to me in plain words with its numbers from check_planned_workouts, and write it only after I agree.",
          },
        },
      ],
    }),
  );
  server.registerPrompt(
    "adjust_plan",
    {
      title: "Adjust my training plan",
      description: "Review how the plan is going against what was done, and adjust the coming weeks.",
      argsSchema: z.object({ reason: z.string().optional().describe("What changed, e.g. \"I was ill this week\" or \"I feel strong\".") }),
    },
    ({ reason }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Please look at how my training plan is going and adjust the coming weeks${reason ? `: ${reason}` : ""}. ` +
              "Use get_plan, get_plan_compliance, get_readiness and check_planned_workouts, use what get_planning_guide says about the research, and tell me what you would change before changing it.",
          },
        },
      ],
    }),
  );
}
