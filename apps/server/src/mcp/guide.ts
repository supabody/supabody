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
export const GUIDE_TOPICS = ["principles", "sessions", "distances", "examples", "special_cases", "race_week", "sources"] as const;
const topicFile = (topic: (typeof GUIDE_TOPICS)[number]) => `${GUIDE_SKILL}/references/${topic.replaceAll("_", "-")}.md`;

/** Race distances, by the heading that starts their part of distances.md and examples.md. */
export const GUIDE_DISTANCES = { "5k": "5 km", "10k": "10 km", half_marathon: "Half marathon", marathon: "Marathon" } as const;
type GuideDistance = keyof typeof GUIDE_DISTANCES;

/** The "## " sections of a file whose heading is the label, alone or followed by ":". */
export function sectionsFor(markdown: string, label: string): string[] {
  return markdown
    .split(/^(?=## )/m)
    .filter((part) => {
      const heading = part.split("\n")[0]!.slice(3).trim();
      return heading === label || heading.startsWith(`${label}:`);
    })
    .map((part) => part.trim());
}

/** Everything needed to plan for one race distance, in one text: what most assistants should read. */
export function guideForDistance(files: SkillFileMap, distance: GuideDistance): string {
  const label = GUIDE_DISTANCES[distance];
  const read = (topic: (typeof GUIDE_TOPICS)[number]) => files.get(topicFile(topic)) ?? "";
  const workflow = skillBody(files.get(`${GUIDE_SKILL}/SKILL.md`) ?? "");
  const distanceSection = sectionsFor(read("distances"), label);
  const examples = sectionsFor(read("examples"), label);
  return [
    `# Planning for a ${label.toLowerCase()} race`,
    "Everything needed for this distance in one text: the workflow, the principles, the distance, the session library and a worked example. Other topics (special_cases, race_week, sources, examples for other distances) are available from get_planning_guide.",
    workflow,
    read("principles"),
    `# ${label}\n\n${distanceSection.map((part) => part.replace(/^## .*\n/, "")).join("\n\n")}`,
    read("sessions"),
    examples.length ? `# Worked example\n\n${examples.join("\n\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");
}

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
    title: "Get the running-plan guide",
    description:
      "Returns Supabody's guide to building running plans from 5 km to the marathon, distilled from research on recreational runners. " +
      "With distance (5k, 10k, half_marathon or marathon): everything needed for that race in one text, namely the workflow with the Supabody tools, the principles, the distance's plan length, key sessions and taper, the session library and a worked example plan. Without arguments: the workflow and the list of topics. " +
      "Topics: principles (rules and ranges with the strength of evidence behind each), sessions (the main session types as steps), distances (plan length, key sessions and taper per race distance), examples (worked example plans), " +
      "special_cases (beginners, coming back, masters, women's health flags, little time, illness), race_week (the last days, pacing and fuelling) and sources (the studies behind it). The same text as the running-plan skill of the Supabody plugins.",
    access: "read",
    input: {
      distance: z.enum(Object.keys(GUIDE_DISTANCES) as [GuideDistance, ...GuideDistance[]]).optional().describe("The race distance being planned for: returns all the planning guide for it in one text."),
      topic: z.enum(GUIDE_TOPICS).optional().describe("One part of the guide. Leave out, with no distance, for the workflow and the list of topics."),
    },
    output: { topic: z.string(), text: z.string() },
    run: async ({ topic, distance }) => {
      if (distance && topic) throw new ToolError("Give distance or topic, not both.");
      if (distance) return { topic: `distance:${distance}`, text: guideForDistance(files, distance) };
      if (topic) {
        const text = files.get(topicFile(topic));
        if (!text) throw new ToolError(`The guide has no topic "${topic}". Call get_planning_guide without a topic for the list.`);
        return { topic, text };
      }
      const workflow = files.get(`${GUIDE_SKILL}/SKILL.md`);
      if (!workflow) throw new ToolError("The running-plan guide is missing on this server.");
      return {
        topic: "workflow",
        text: skillBody(workflow),
        hint: "Pass distance (5k, 10k, half_marathon or marathon) to get everything for one race in a single call.",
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
              "Use my Supabody data: start with get_running_base and get_planning_guide, ask me what you need to know about my week, " +
              "propose the plan in plain words, check it with check_planned_workouts, and write it only after I agree.",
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
              "Use get_plan, get_plan_compliance, get_readiness and check_planned_workouts, follow get_planning_guide, and tell me what you would change before changing it.",
          },
        },
      ],
    }),
  );
}
