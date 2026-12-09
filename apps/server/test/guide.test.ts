import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GUIDE_DISTANCES, GUIDE_TOPICS, sectionsFor } from "../src/mcp/guide.js";
import { planTargets, runningTargetDefaults, runningTargets } from "../src/metrics/plan-targets.js";
import { PACE_BANDS } from "../src/metrics/running-base.js";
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
  it("returns the workflow with its topics, and each topic's text", async () => {
    const { call, client } = await assistant("guide@example.com");
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "get_planning_guide");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool!.description!.length).toBeLessThan(1024);

    const start = await call<any>("get_planning_guide");
    expect(start.topic).toBe("workflow");
    expect(start.text).toContain("get_running_base");
    expect(start.text).not.toMatch(/^---/);
    expect(start.topics.map((topic: any) => topic.topic)).toEqual([...GUIDE_TOPICS]);
    for (const topic of start.topics) expect(topic.about.length).toBeGreaterThan(10);

    const files = readSkillFiles();
    for (const topic of GUIDE_TOPICS) {
      const part = await call<any>("get_planning_guide", { topic });
      expect(part.text).toBe(files.get(`running-plan/references/${topic.replaceAll("_", "-")}.md`));
    }
  });

  it("returns everything for one race distance in a single call", async () => {
    const { call, client } = await assistant("guide-distance@example.com");
    for (const distance of Object.keys(GUIDE_DISTANCES)) {
      const guide = await call<any>("get_planning_guide", { distance });
      expect(guide.topic).toBe(`distance:${distance}`);
      // The workflow, the principles, the distance's own section, the sessions and its worked example.
      for (const part of ["## Workflow", "# Principles", "**Plan length:**", "# Sessions", "# Worked example"]) expect(guide.text, `${distance}: ${part}`).toContain(part);
      expect(guide.text.split(/\s+/).length).toBeLessThan(6000);
    }
    // The marathon text has the marathon's distance section and example, not the 10 km's.
    const marathon = (await call<any>("get_planning_guide", { distance: "marathon" })).text;
    expect(marathon).toContain("16 weeks from 40 km a week");
    expect(marathon).not.toContain("10 weeks from 25 km a week");
    const both = await client.callTool({ name: "get_planning_guide", arguments: { distance: "5k", topic: "sources" } });
    expect(both.isError).toBe(true);
  });

  it("has an example week that plan_workouts accepts as it is", async () => {
    const { call } = await assistant("guide-example-week@example.com");
    const examples = readSkillFiles().get("running-plan/references/examples.md")!;
    const json = /```json\n([\s\S]+?)\n```/.exec(examples)![1]!;
    const { workouts } = JSON.parse(json);
    const check = await call<any>("check_planned_workouts", { workouts });
    expect(check.weeks.find((week: any) => week.runs > 0)).toMatchObject({ runs: 4, runDistanceM: 60_500 });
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
    expect(names).toEqual(["check-in", "coach", "log", "plan", "running-plan", "weekly-review"]);
    const running = entries.find((entry) => entry.frontmatter.name === "running-plan")!;
    const manifest = await skills.read(running);
    expect(manifest.body).toContain("check_planned_workouts");
    const principles = await skills.read(running, "references/principles.md");
    expect(principles.text).toBe(readSkillFiles().get("running-plan/references/principles.md"));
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

  it("give the same pace bands as get_running_base", () => {
    const sessions = readSkillFiles().get("running-plan/references/sessions.md")!;
    const rows = [...sessions.matchAll(/^\| [^|]+ \| (\d+)–(\d+) % \|/gm)].map((match) => [Number(match[1]), Number(match[2])]);
    expect(rows).toEqual(PACE_BANDS.map((band) => [band.low, band.high]));
  });

  it("have worked examples whose weeks are what generate_plan_targets gives the same runner", () => {
    const examples = readSkillFiles().get("running-plan/references/examples.md")!;
    // The runner each example describes: weekly running, longest run of the last 30 days, race distance, weeks.
    const runners = [
      { label: "Marathon", fitness: 45, weeklyM: 40_000, longestM: 16_000, raceM: 42_195, weeks: 16 },
      { label: "Half marathon", fitness: 35, weeklyM: 30_000, longestM: 12_000, raceM: 21_097.5, weeks: 12 },
      { label: "10 km", fitness: 30, weeklyM: 25_000, longestM: 8_000, raceM: 10_000, weeks: 10 },
    ];
    for (const runner of runners) {
      const [section] = sectionsFor(examples, runner.label);
      expect(section, runner.label).toBeTruthy();
      const table = [...section!.matchAll(/^\| (\d+) \| (\w+) \| ([\d.]+) \| ([\d.]+|race) \|/gm)].map((row) => ({
        phase: row[2],
        distanceM: Number(row[3]) * 1000,
        longRunM: row[4] === "race" ? undefined : Number(row[4]) * 1000,
      }));
      const monday = "2027-01-04";
      const race = new Date(Date.parse(monday) + (runner.weeks * 7 - 1) * 86_400_000).toISOString().slice(0, 10);
      // Fitness (training load a day) about what such a runner has; distances scale from their weekly running.
      const targets = planTargets({ from: monday, to: race, event: true, ctl: runner.fitness, atl: runner.fitness, weeklyHours: null, ...runningTargetDefaults(runner.raceM) });
      const generated = runningTargets(targets, { recentWeeklyM: runner.weeklyM, longest30DaysM: runner.longestM, raceDistanceM: runner.raceM });
      expect(table, runner.label).toEqual(generated.weeks.map((week) => ({ phase: week.phase, distanceM: week.distanceM, longRunM: week.longRunM })));
    }
  });

  it("point only at reference files that exist", () => {
    const files = readSkillFiles();
    for (const [file, content] of files) {
      const skill = file.split("/")[0]!;
      for (const [, ref] of content.matchAll(/`(references\/[a-z-]+\.md)`/g)) expect(files.has(`${skill}/${ref}`), `${file} names ${ref}`).toBe(true);
    }
  });
});
