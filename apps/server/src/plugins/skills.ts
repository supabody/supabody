import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pluginSourceDir } from "./bundles.js";

/**
 * The skills in plugins/src/skills, read once: every file of every skill
 * (SKILL.md and its references), keyed by path under skills/, with the shared
 * shared guide (guide.md) filled in. The plugins, the MCP Skills extension and the
 * get_planning_guide tool all serve these same files.
 */
export type SkillFileMap = ReadonlyMap<string, string>;

function walk(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return walk(path.join(dir, entry.name), relative);
      return entry.isFile() ? [relative] : [];
    });
}

const cache = new Map<string, SkillFileMap>();

/** `<skill>/SKILL.md`, `<skill>/references/<file>.md` and so on, for every skill. */
export function readSkillFiles(sourceDir = pluginSourceDir()): SkillFileMap {
  const cached = cache.get(sourceDir);
  if (cached) return cached;
  const guide = readFileSync(path.join(sourceDir, "guide.md"), "utf8").trim();
  const files = new Map<string, string>();
  for (const file of walk(path.join(sourceDir, "skills"))) {
    files.set(file, readFileSync(path.join(sourceDir, "skills", file), "utf8").replace("{{guide}}", guide));
  }
  cache.set(sourceDir, files);
  return files;
}

/** The text after a SKILL.md's frontmatter. */
export function skillBody(markdown: string): string {
  return markdown.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
}
