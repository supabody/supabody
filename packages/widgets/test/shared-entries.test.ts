import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The entries a chat widget imports (`@dynadash/shared/widgets`, `@dynadash/shared/diary`)
 * end up in a document a host loads into a chat, so nothing they reach may pull in Zod
 * or a Node module.
 */

const here = path.resolve(import.meta.dirname, "../../shared/src");

function reached(entry: string, seen = new Map<string, string[]>()): Map<string, string[]> {
  if (seen.has(entry)) return seen;
  const source = readFileSync(path.join(here, entry), "utf8");
  const imports = [...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map((match) => match[1]!);
  seen.set(entry, imports);
  for (const target of imports) if (target.startsWith("./")) reached(target.slice(2).replace(/\.js$/, ".ts"), seen);
  return seen;
}

describe("the entries a widget imports", () => {
  it.each(["widgets.ts", "diary.ts"])("%s reaches no Zod and no Node module", (entry) => {
    const files = reached(entry);
    const outside = [...files.values()].flat().filter((target) => !target.startsWith("./"));
    expect(outside).toEqual([]);
    for (const file of files.keys()) expect(readFileSync(path.join(here, file), "utf8"), file).not.toMatch(/\bprocess\.|\bBuffer\b|require\(/);
  });

  it("the diary entry carries the reader, the chunking and the field names, and no schema", async () => {
    const diary = await import("@dynadash/shared/diary");
    expect(typeof diary.readDiaryCsv).toBe("function");
    expect(typeof diary.chunkImportMeals).toBe("function");
    expect(diary.DIARY_FIELDS).toContain("energyKcal");
    expect("importMealSchema" in diary).toBe(false);
  });
});
