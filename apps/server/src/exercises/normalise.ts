import {
  type Equipment,
  type ExerciseCategory,
  type ExerciseCredit,
  type ExerciseMedia,
  type LibraryExercise,
  type Muscle,
  type MuscleGroup,
  type TrackingType,
  MUSCLES,
  muscleGroupOf,
} from "@supabody/shared";

/**
 * Turns the upstream exercise datasets into Supabody's library entries (pure functions; the
 * network part is in update-cli.ts). Two bundles come out, kept apart because of their licences:
 *  - core: yuhonas/free-exercise-db (Unlicense). Text and data only: its images have no licence.
 *  - wger: wger.de exercises (CC-BY-SA 3/4 or CC0 per record) that are not in core, plus wger
 *    images credited per image and attached to the matching core exercise.
 */

// ---------------------------------------------------------------- core (free-exercise-db)

export interface FreeExerciseDbEntry {
  id: string;
  name: string;
  force: string | null;
  level: string;
  mechanic: string | null;
  equipment: string | null;
  primaryMuscles: string[];
  secondaryMuscles: string[];
  instructions: string[];
  category: string;
}

export interface Overrides {
  /** Library id → tracking type, where the rules below get it wrong. */
  trackingType: Record<string, TrackingType>;
  /** wger exercise id → core id, for matches the name comparison misses. */
  wgerMatches: Record<string, string>;
  /** wger exercise ids never to import (duplicates under another name, junk). */
  wgerSkip: string[];
}

const CORE_EQUIPMENT: Record<string, Equipment> = {
  barbell: "barbell", dumbbell: "dumbbell", kettlebells: "kettlebell", cable: "cable", machine: "machine", "body only": "bodyweight",
  bands: "band", "e-z curl bar": "ez_bar", "medicine ball": "medicine_ball", "exercise ball": "exercise_ball", "foam roll": "foam_roll", other: "other",
};

const muscle = (value: string): Muscle | null => ((MUSCLES as readonly string[]).includes(value) ? (value as Muscle) : null);
const muscles = (values: string[]): Muscle[] => [...new Set(values.map(muscle).filter((m): m is Muscle => m !== null))];

const oneOf = <T extends string>(value: string | null | undefined, allowed: readonly T[]): T | null =>
  value != null && (allowed as readonly string[]).includes(value) ? (value as T) : null;

/** How sets are logged, from the category, the force and the equipment; overrides win. */
export function trackingTypeFor(entry: { id: string; category: ExerciseCategory; force: string | null; equipment: Equipment | null; name: string }, overrides: Overrides): TrackingType {
  const set = overrides.trackingType[entry.id];
  if (set) return set;
  const name = entry.name.toLowerCase();
  if (/\b(sled|prowler|farmer|carry|yoke)\b/.test(name)) return "weight_distance";
  if (entry.category === "cardio") return "distance_duration";
  const isHold = /\b(plank|wall sit|hold|dead hang|l sit)\b/.test(name.replace(/-/g, " "));
  if (entry.category === "stretching" || entry.force === "static" || isHold) return entry.equipment && entry.equipment !== "bodyweight" && entry.equipment !== "exercise_ball" && entry.equipment !== "foam_roll" ? "weight_duration" : "duration";
  if (entry.equipment === "bodyweight" || entry.equipment === "pull_up_bar" || entry.equipment === "exercise_ball" || entry.equipment === "foam_roll") return "bodyweight_reps";
  return "weight_reps";
}

function groupFor(primary: Muscle[], category: ExerciseCategory, fallback: MuscleGroup | null): MuscleGroup {
  if (category === "cardio" || category === "olympic_weightlifting") return "full_body";
  const groups = new Set(primary.map(muscleGroupOf));
  if (groups.size === 1) return [...groups][0]!;
  if (groups.size > 1) return groups.has("legs") && (groups.has("back") || groups.has("shoulders")) ? "full_body" : muscleGroupOf(primary[0]!);
  return fallback ?? "full_body";
}

const CORE_CREDIT: ExerciseCredit = {
  licence: "Unlicense",
  licenceUrl: "https://unlicense.org/",
  authors: [],
  sourceUrl: "https://github.com/yuhonas/free-exercise-db",
  basedOn: null,
  changes: null,
};

export function normaliseCore(entries: FreeExerciseDbEntry[], overrides: Overrides): LibraryExercise[] {
  return entries.map((entry) => {
    const category = (entry.category.replace(/ /g, "_") as ExerciseCategory);
    const equipment = entry.equipment ? (CORE_EQUIPMENT[entry.equipment] ?? "other") : null;
    const primaryMuscles = muscles(entry.primaryMuscles);
    return {
      id: entry.id,
      source: "core",
      name: entry.name.trim(),
      aliases: [],
      primaryMuscles,
      secondaryMuscles: muscles(entry.secondaryMuscles).filter((m) => !primaryMuscles.includes(m)),
      muscleGroup: groupFor(primaryMuscles, category, null),
      equipment,
      category,
      level: oneOf(entry.level, ["beginner", "intermediate", "expert"] as const),
      force: oneOf(entry.force, ["push", "pull", "static"] as const),
      mechanic: oneOf(entry.mechanic, ["compound", "isolation"] as const),
      trackingType: trackingTypeFor({ id: entry.id, category, force: entry.force, equipment, name: entry.name }, overrides),
      instructions: entry.instructions.map((line) => line.trim()).filter(Boolean),
      credit: { ...CORE_CREDIT, sourceUrl: `https://github.com/yuhonas/free-exercise-db/tree/main/exercises/${encodeURIComponent(entry.id)}` },
      media: [],
    } satisfies LibraryExercise;
  });
}

// ---------------------------------------------------------------- wger

interface WgerLicence { id: number; short_name: string; url: string }
interface WgerAuthored {
  license: number | { id: number };
  license_author?: string | null;
  license_title?: string | null;
  license_derivative_source_url?: string | null;
  author_history?: string[];
}
export interface WgerImage extends WgerAuthored {
  uuid: string;
  image: string;
  thumbnails?: { medium?: string };
  is_main: boolean;
  is_ai_generated?: boolean;
}
export interface WgerVideo extends WgerAuthored { uuid: string; video: string; is_main: boolean }
export interface WgerTranslation extends WgerAuthored {
  name: string;
  description: string;
  language: number;
  aliases: { alias: string }[];
}
export interface WgerExercise extends WgerAuthored {
  id: number;
  uuid: string;
  category: { id: number; name: string };
  muscles: { id: number }[];
  muscles_secondary: { id: number }[];
  equipment: { id: number; name: string }[];
  images: WgerImage[];
  videos?: WgerVideo[];
  translations: WgerTranslation[];
}

const ENGLISH = 2;

const WGER_MUSCLE: Record<number, Muscle> = {
  1: "biceps", 2: "shoulders", 3: "chest", 4: "chest", 5: "triceps", 6: "abdominals", 7: "calves", 8: "glutes",
  9: "traps", 10: "quadriceps", 11: "hamstrings", 12: "lats", 13: "biceps", 14: "abdominals", 15: "calves",
};
const WGER_EQUIPMENT: Record<number, Equipment> = {
  1: "barbell", 2: "ez_bar", 3: "dumbbell", 4: "bodyweight", 5: "exercise_ball", 6: "pull_up_bar", 7: "bodyweight",
  8: "bench", 9: "bench", 10: "kettlebell", 11: "band", 12: "cable",
};
const EQUIPMENT_WORD: Partial<Record<Equipment, string>> = { barbell: "barbell", dumbbell: "dumbbell", kettlebell: "kettlebell", cable: "cable", ez_bar: "ez bar", band: "band" };
const WGER_GROUP:Record<string, MuscleGroup> = { Abs: "core", Arms: "arms", Back: "back", Calves: "legs", Cardio: "full_body", Chest: "chest", Legs: "legs", Shoulders: "shoulders" };

/** wger's exercise-level licence object or a translation's/media's licence id. */
const licenceId = (value: WgerAuthored["license"]) => (typeof value === "number" ? value : value.id);

function creditFor(item: WgerAuthored, licences: Map<number, WgerLicence>, sourceUrl: string, changes: string | null): ExerciseCredit {
  const licence = licences.get(licenceId(item.license));
  const authors = [...new Set([item.license_author ?? "", ...(item.author_history ?? [])].map((a) => a.trim()).filter(Boolean))];
  return { licence: licence?.short_name ?? "unknown", licenceUrl: licence?.url ?? null, authors, sourceUrl, basedOn: item.license_derivative_source_url || null, changes };
}

/** wger descriptions are HTML: list items become steps, paragraphs become steps, tags go. */
export function htmlToSteps(html: string): string[] {
  const decode = (text: string) =>
    text.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'");
  const parts = /<li[\s>]/i.test(html) ? [...html.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => m[1]!) : html.split(/<\/p>|<br\s*\/?>|\n{2,}/i);
  return parts.map((part) => decode(part.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()).filter(Boolean);
}

/** Lower case, words only, so "Bench Press - Medium Grip" and "bench press (medium grip)" compare equal. */
export function nameKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\bdumbbells\b/g, "dumbbell")
    .replace(/\bkettlebells\b/g, "kettlebell")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((word) => word && word !== "the" && word !== "a" && word !== "with")
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word))
    .sort()
    .join(" ");
}

export interface WgerBundle {
  /** wger exercises that are not in core, as library entries of their own. */
  exercises: LibraryExercise[];
  /** wger media for core exercises: core id → media. */
  coreMedia: Record<string, ExerciseMedia[]>;
  /** Images to download: wger URL → path under the media folder. */
  downloads: { url: string; path: string }[];
  stats: { total: number; matched: number; ownEntries: number; skipped: number; images: number; videos: number; aiImagesLeftOut: number };
}

export function normaliseWger(records: WgerExercise[], licenceList: WgerLicence[], core: LibraryExercise[], overrides: Overrides): WgerBundle {
  const licences = new Map(licenceList.map((l) => [l.id, l]));
  const coreByKey = new Map<string, string>();
  for (const entry of core) coreByKey.set(nameKey(entry.name), entry.id);

  const bundle: WgerBundle = { exercises: [], coreMedia: {}, downloads: [], stats: { total: records.length, matched: 0, ownEntries: 0, skipped: 0, images: 0, videos: 0, aiImagesLeftOut: 0 } };
  const usedIds = new Set<string>();

  for (const record of [...records].sort((a, b) => a.id - b.id)) {
    const english = record.translations.find((t) => t.language === ENGLISH);
    if (!english || overrides.wgerSkip.includes(String(record.id))) {
      bundle.stats.skipped++;
      continue;
    }
    const page = `https://wger.de/exercise/${record.id}/view-base`;
    const aliases = english.aliases.map((a) => a.alias.trim()).filter(Boolean);
    // Exact name match only (a wrong match would show another exercise's picture), also with the
    // equipment word added: "Hip Thrust" with a barbell is core's "Barbell Hip Thrust".
    const equipmentWord = record.equipment.map((e) => EQUIPMENT_WORD[WGER_EQUIPMENT[e.id] ?? "other"]).find(Boolean);
    const candidates = [english.name, ...aliases].flatMap((n) => (equipmentWord ? [n, `${equipmentWord} ${n}`] : [n]));
    const coreId = overrides.wgerMatches[String(record.id)] ?? candidates.map((n) => coreByKey.get(nameKey(n))).find(Boolean);

    // Images are copied (resized to wger's 400 px thumbnail); videos are linked on wger.de.
    const media: ExerciseMedia[] = [];
    for (const image of [...record.images].sort((a, b) => Number(b.is_main) - Number(a.is_main))) {
      if (image.is_ai_generated) {
        bundle.stats.aiImagesLeftOut++;
        continue;
      }
      const url = image.thumbnails?.medium ?? image.image;
      const file = `wger/${image.uuid}${url.endsWith(".png") ? ".png" : url.slice(url.lastIndexOf("."))}`;
      bundle.downloads.push({ url, path: file });
      media.push({ kind: "image", url: `/exercise-media/${file}`, credit: creditFor(image, licences, `https://wger.de/exercise/${record.id}/view-base`, image.thumbnails?.medium ? "resized to 400 px" : null) });
      bundle.stats.images++;
    }
    for (const video of [...(record.videos ?? [])].sort((a, b) => Number(b.is_main) - Number(a.is_main))) {
      media.push({ kind: "video", url: video.video, credit: creditFor(video, licences, `https://wger.de/exercise/${record.id}/view-base`, null) });
      bundle.stats.videos++;
    }

    if (coreId) {
      bundle.stats.matched++;
      if (media.length) (bundle.coreMedia[coreId] ??= []).push(...media);
      continue;
    }

    const category: ExerciseCategory = record.category.name === "Cardio" ? "cardio" : "strength";
    const equipmentList = record.equipment.map((e) => WGER_EQUIPMENT[e.id]).filter((e): e is Equipment => Boolean(e));
    const equipment = equipmentList.find((e) => e !== "bench" && e !== "bodyweight") ?? equipmentList[0] ?? null;
    const primaryMuscles = [...new Set(record.muscles.map((m) => WGER_MUSCLE[m.id]).filter((m): m is Muscle => Boolean(m)))];
    let id = `wger_${record.id}`;
    while (usedIds.has(id)) id += "_";
    usedIds.add(id);
    const name = english.name.trim();
    bundle.exercises.push({
      id,
      source: "wger",
      name,
      aliases,
      primaryMuscles,
      secondaryMuscles: [...new Set(record.muscles_secondary.map((m) => WGER_MUSCLE[m.id]).filter((m): m is Muscle => Boolean(m)))].filter((m) => !primaryMuscles.includes(m)),
      muscleGroup: groupFor(primaryMuscles, category, WGER_GROUP[record.category.name] ?? null),
      equipment,
      category,
      level: null,
      force: null,
      mechanic: null,
      trackingType: trackingTypeFor({ id, category, force: null, equipment, name }, overrides),
      instructions: htmlToSteps(english.description),
      // The text is the English translation's; the record's own licence covers muscles and equipment and is credited alongside.
      credit: mergeCredits(creditFor(english, licences, page, "HTML formatting removed"), creditFor(record, licences, page, null)),
      media,
    });
    bundle.stats.ownEntries++;
  }
  return bundle;
}

/** One credit line for text plus data: the stricter licence first, every author once. */
function mergeCredits(text: ExerciseCredit, data: ExerciseCredit): ExerciseCredit {
  const strict = text.licence.startsWith("CC-BY-SA") ? text : data.licence.startsWith("CC-BY-SA") ? data : text;
  return { ...strict, authors: [...new Set([...text.authors, ...data.authors])], sourceUrl: text.sourceUrl, changes: text.changes };
}
