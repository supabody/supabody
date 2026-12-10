import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GUIDE_TOPICS } from "../src/mcp/guide.js";
import { readSkillFiles } from "../src/plugins/skills.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ALL = ["activity", "assistant_access"] as const;
async function assistant(email: string, consents: readonly string[] = ALL) {
  const user = await t.createUser(email, [...consents] as never);
  return { ...user, ...(await t.connectAssistant(user.api)) };
}

describe("the running-plan guide over MCP", () => {
  it("returns the briefing and the evidence in one call, and each topic's text", async () => {
    const { call, client } = await assistant("guide@example.com");
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "get_planning_guide");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool!.description!.length).toBeLessThan(1024);

    const files = readSkillFiles();
    const start = await call<any>("get_planning_guide");
    expect(start.topic).toBe("briefing");
    expect(start.text).toContain("You design the plan");
    expect(start.text).toContain(files.get("running-plan/references/evidence.md"));
    expect(start.text).not.toMatch(/^---/);
    expect(start.text.split(/\s+/).length).toBeLessThan(4000);
    expect(start.topics.map((topic: any) => topic.topic)).toEqual([...GUIDE_TOPICS]);
    for (const topic of start.topics) expect(topic.about.length).toBeGreaterThan(10);

    for (const topic of GUIDE_TOPICS) {
      const part = await call<any>("get_planning_guide", { topic });
      expect(part.text).toBe(files.get(`running-plan/references/${topic.replaceAll("_", "-")}.md`));
    }
  });

  it("names only tools the server has", async () => {
    const { client } = await assistant("guide-tools@example.com");
    const tools = new Set((await client.listTools()).tools.map((tool) => tool.name));
    for (const [file, text] of readSkillFiles()) {
      if (!file.startsWith("running-plan/")) continue;
      for (const [, name] of text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
        if (/^(get|list|set|save|plan|check|log|update|delete|push|move|skip|generate)_/.test(name!)) expect(tools.has(name!), `${file} names ${name}`).toBe(true);
      }
    }
  });

  it("has a workout example that plan_workouts accepts as it is", async () => {
    const { call } = await assistant("guide-example-week@example.com");
    const workouts = readSkillFiles().get("running-plan/references/workouts.md")!;
    const json = /```json\n([\s\S]+?)\n```/.exec(workouts)![1]!;
    const check = await call<any>("check_planned_workouts", { workouts: [JSON.parse(json)] });
    expect(check.weeks[0]).toMatchObject({ runs: 1, runDistanceM: 13_000, hardSessions: 1 });
  });

  it("offers prompts that start a plan and adjust one", async () => {
    const { client } = await assistant("guide-prompts@example.com");
    const { prompts } = await client.listPrompts();
    expect(prompts.map((prompt) => prompt.name).sort()).toEqual(["adjust_plan", "plan_race"]);
    const race = await client.getPrompt({ name: "plan_race", arguments: { race: "Helsinki Marathon", date: "2027-08-14", goal: "under 4 hours" } });
    const text = (race.messages[0]!.content as { text: string }).text;
    expect(text).toContain("Helsinki Marathon on 2027-08-14 (goal: under 4 hours)");
    expect(text).toContain("check_planned_workouts");
  });

  it("serves every skill through the Skills extension, verified against its entry", async () => {
    const { client } = await assistant("guide-skills@example.com");
    const skills = new SkillsClient(client);
    expect(skills.supported).toBe(true);
    const { skills: entries } = await skills.list();
    const names = entries.map((entry) => entry.frontmatter.name).sort();
    expect(names).toEqual(["check-in", "insights", "log", "plan", "running-plan", "weekly-review"]);
    const running = entries.find((entry) => entry.frontmatter.name === "running-plan")!;
    const manifest = await skills.read(running);
    expect(manifest.body).toContain("check_planned_workouts");
    const evidence = await skills.read(running, "references/evidence.md");
    expect(evidence.text).toBe(readSkillFiles().get("running-plan/references/evidence.md"));
  });

  it("serves nothing while assistant access is off", async () => {
    const { client, call } = await assistant("guide-off@example.com", ["activity"]);
    await expect(call("get_planning_guide")).rejects.toThrow(/assistant access/i);
    const { skills } = await new SkillsClient(client).list();
    expect(skills).toEqual([]);
  });
});

describe("the skill sources", () => {
  it("are all valid Agent Skills, with frontmatter that strict parsers accept", async () => {
    const bySkill = new Map<string, Record<string, string>>();
    for (const [file, content] of readSkillFiles()) {
      const [skill, ...rest] = file.split("/");
      bySkill.set(skill!, { ...bySkill.get(skill!), [rest.join("/")]: content });
    }
    for (const [skill, files] of bySkill) {
      const entry = await skillEntry(skill, files);
      expect(entry.frontmatter.name).toBe(skill);
    }
  });

  it("cite only sources that are listed, in the skill and in the guardrails", async () => {
    const files = readSkillFiles();
    const listed = new Set([...files.get("running-plan/references/sources.md")!.matchAll(/^- \*\*([a-z0-9]+)\*\*/gm)].map((match) => match[1]));
    expect(listed.size).toBeGreaterThan(30);
    const { readFileSync } = await import("node:fs");
    const guardrails = readFileSync(new URL("../src/planning/guardrails.ts", import.meta.url), "utf8");
    const cited = [
      ...[...files].filter(([file]) => file.startsWith("running-plan/") && !file.endsWith("sources.md")).flatMap(([, text]) => [...text.matchAll(/\b([a-z]+(?:19|20)\d{2})\b/g)].map((match) => match[1]!)),
      ...[...guardrails.matchAll(/source: "([a-z]+\d{4})"/g)].map((match) => match[1]!),
    ];
    expect(cited.length).toBeGreaterThan(20);
    for (const key of cited) expect(listed.has(key), key).toBe(true);
  });

  it("point only at reference files that exist", () => {
    const files = readSkillFiles();
    for (const [file, content] of files) {
      const skill = file.split("/")[0]!;
      for (const [, ref] of content.matchAll(/`(references\/[a-z-]+\.md)`/g)) expect(files.has(`${skill}/${ref}`), `${file} names ${ref}`).toBe(true);
    }
  });
});
