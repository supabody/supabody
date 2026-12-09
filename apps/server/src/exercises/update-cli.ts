import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Overrides, type FreeExerciseDbEntry, type WgerExercise, normaliseCore, normaliseWger } from "./normalise.js";
import { exerciseDataDir } from "./library.js";

/**
 * Refreshes the shipped exercise library from its sources (run with `pnpm exercises:update`, then
 * review the diff). Downloads only what is not there yet, one request at a time with a pause.
 * Pass --no-media to skip image downloads.
 */

const FREE_EXERCISE_DB = "https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/dist/exercises.json";
const WGER = "https://wger.de/api/v2";
const HEADERS = { "user-agent": "supabody-exercise-import (+https://github.com/supabody/supabody)" };

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: HEADERS });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function wgerAll<T>(resource: string): Promise<T[]> {
  const out: T[] = [];
  let next: string | null = `${WGER}/${resource}/?limit=200`;
  while (next) {
    const page: { results: T[]; next: string | null } = await getJson(next);
    out.push(...page.results);
    next = page.next;
    await pause(500);
  }
  return out;
}

const write = (file: string, value: unknown) => writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`);

const dir = exerciseDataDir();
const overrides = JSON.parse(readFileSync(path.join(dir, "overrides.json"), "utf8")) as Overrides;
const today = new Date().toISOString().slice(0, 10);

console.log("Fetching free-exercise-db …");
const core = normaliseCore(await getJson<FreeExerciseDbEntry[]>(FREE_EXERCISE_DB), overrides);
mkdirSync(path.join(dir, "core"), { recursive: true });
write(path.join(dir, "core/exercises.json"), { source: FREE_EXERCISE_DB, retrieved: today, exercises: core });

console.log("Fetching wger exercises …");
const [records, licences] = [await wgerAll<WgerExercise>("exerciseinfo"), await wgerAll<{ id: number; short_name: string; url: string }>("license")];
const wger = normaliseWger(records, licences, core, overrides);
mkdirSync(path.join(dir, "wger/media/wger"), { recursive: true });
write(path.join(dir, "wger/exercises.json"), { source: `${WGER}/exerciseinfo/`, retrieved: today, exercises: wger.exercises, coreMedia: wger.coreMedia });

if (!process.argv.includes("--no-media")) {
  const missing = wger.downloads.filter((d) => !existsSync(path.join(dir, "wger/media", d.path)));
  console.log(`Downloading ${missing.length} images …`);
  for (const [i, download] of missing.entries()) {
    const response = await fetch(download.url, { headers: HEADERS });
    if (!response.ok) {
      console.warn(`  skipped ${download.url}: HTTP ${response.status}`);
      continue;
    }
    writeFileSync(path.join(dir, "wger/media", download.path), Buffer.from(await response.arrayBuffer()));
    if (i % 50 === 49) console.log(`  ${i + 1}/${missing.length}`);
    await pause(300);
  }
}

console.log(`core: ${core.length} exercises`);
console.log(`wger: ${JSON.stringify(wger.stats)}`);
