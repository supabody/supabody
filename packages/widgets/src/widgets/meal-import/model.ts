import {
  CSV_DELIMITERS, type CsvDelimiter, CsvFileError, DIARY_BASE_FIELDS, DIARY_FIELD_LABELS, type DateOrder, type DiaryField, type DiaryPreview, type EnergyUnit, HEADLINE_KEYS, HEADLINE_NUTRIENTS, IMPORT_APPS,
  IMPORT_MEALS_PER_CALL, type ImportApp, type ImportMeal, OTHER_NUTRIENTS, chunkImportMeals, proposeMapping, readDiaryCsv,
} from "@supabody/shared/diary";
import type { MealImportSetup } from "@supabody/shared/widgets";
import { isNumber, isRecord } from "../../lib/format.js";

/**
 * The importer's logic, apart from its drawing: reading a file with the user's choices,
 * the parts it is sent in, adding up what the tools answer, and the note for the model.
 * Pure; the view holds the state and talks to the host.
 */

/** Reading takes about a tenth of a second per megabyte on a laptop and several times that on a phone. Above this the view would stall, so the user is asked to split the file. */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** About how much one call may carry; a file with very long meals is sent in smaller parts. */
const MAX_CALL_CHARS = 400_000;
export const LISTED = 50;

/** Without word from the server the importer assumes the least: alcohol is not tracked, and the server says what is not allowed. */
export const DEFAULT_SETUP: MealImportSetup = { blocked: null, alcoholTracking: false, timeZone: "UTC" };

export function readSetup(value: unknown): MealImportSetup | null {
  if (!isRecord(value)) return null;
  return {
    blocked: typeof value.blocked === "string" && value.blocked !== "" ? value.blocked : null,
    alcoholTracking: value.alcoholTracking === true,
    timeZone: typeof value.timeZone === "string" ? value.timeZone : "UTC",
  };
}

/** How the user (or the assistant's call) wants the file read; everything left out is detected. */
export interface Choices {
  app?: ImportApp | undefined;
  /** Field to column position or header text, or null for "leave this field out". */
  mapping: Record<string, number | string | null>;
  dateOrder?: DateOrder | undefined;
  energyUnit?: EnergyUnit | undefined;
  grouping?: "meals" | "lines" | undefined;
  delimiter?: CsvDelimiter | undefined;
  decimalComma?: boolean | undefined;
  lineOffset?: number | undefined;
}
export const NO_CHOICES: Choices = { mapping: {} };

const oneOf = <Value extends string>(value: unknown, allowed: readonly Value[]): Value | undefined => (typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as Value) : undefined);

/** The file and the settings of a preview_meal_import call, when its arguments reached the widget. Null when they hold no file text. */
export function fromToolInput(args: Record<string, unknown> | null): { csv: string; choices: Choices } | null {
  if (!args || typeof args.csv !== "string" || args.csv.trim() === "") return null;
  const mapping: Choices["mapping"] = {};
  if (isRecord(args.mapping)) {
    for (const [field, target] of Object.entries(args.mapping)) if (target === null || typeof target === "string" || (isNumber(target) && Number.isInteger(target) && target >= 0)) mapping[field] = target;
  }
  return {
    csv: args.csv,
    choices: {
      mapping,
      app: oneOf(args.app, IMPORT_APPS),
      dateOrder: oneOf(args.dateOrder, ["ymd", "dmy", "mdy"] as const),
      energyUnit: oneOf(args.energyUnit, ["kcal", "kJ"] as const),
      grouping: oneOf(args.grouping, ["meals", "lines"] as const),
      delimiter: oneOf(args.delimiter, CSV_DELIMITERS),
      decimalComma: typeof args.decimalComma === "boolean" ? args.decimalComma : undefined,
      lineOffset: isNumber(args.lineOffset) && Number.isInteger(args.lineOffset) && args.lineOffset >= 0 ? args.lineOffset : undefined,
    },
  };
}

/**
 * Reads the file as chosen. While the user does not track alcohol, no column is read as
 * alcohol, whatever the file or the choices say: a figure the user is never shown is not
 * brought in behind their back.
 */
export function readFile(input: string | Uint8Array, choices: Choices, setup: MealImportSetup): { preview: DiaryPreview } | { error: string } {
  try {
    return { preview: readDiaryCsv(input, { ...choices, mapping: { ...choices.mapping, ...(setup.alcoholTracking ? {} : { alcoholG: null }) } }) };
  } catch (error) {
    if (error instanceof CsvFileError) return { error: error.message };
    throw error;
  }
}

/** The header of the column that holds alcohol and is left out because tracking is off; null when there is none. */
export function alcoholLeftOut(preview: DiaryPreview, setup: MealImportSetup): string | null {
  if (setup.alcoholTracking) return null;
  const index = proposeMapping(preview.columns.map((column) => column.header)).alcoholG;
  return index === undefined ? null : preview.columns[index]!.header;
}

/** True while the order of day and month is a guess: the user has to say before anything goes on. */
export const needsDateOrder = (preview: DiaryPreview): boolean => !preview.settings.dateOrderCertain && preview.settings.dateOrder !== "ymd";

/**
 * One date of the file as it reads day first and as it reads month first, for the user to
 * tell which is right. Taken from a meal whose day and month differ; null when none does.
 */
export function differingDate(preview: DiaryPreview): { dmy: string; mdy: string } | null {
  for (const meal of preview.meals) {
    const [year, month, day] = meal.date.split("-");
    if (!year || !month || !day || month === day || Number(day) > 12) continue;
    const swapped = `${year}-${day}-${month}`;
    return preview.settings.dateOrder === "dmy" ? { dmy: meal.date, mdy: swapped } : { dmy: swapped, mdy: meal.date };
  }
  return null;
}

/** The choices after the user said what one column is (null: not imported). */
export function withColumn(choices: Choices, preview: DiaryPreview, index: number, field: DiaryField | null): Choices {
  const mapping = { ...choices.mapping };
  const before = preview.columns[index]?.field ?? null;
  // An earlier choice that pointed at this column, by position or by header, gives way.
  const header = preview.columns[index]?.header.toLowerCase();
  for (const [name, target] of Object.entries(mapping)) if (target === index || (typeof target === "string" && target.trim().toLowerCase() === header)) delete mapping[name];
  if (before !== null && before !== field) mapping[before] = null;
  if (field !== null) mapping[field] = index;
  return { ...choices, mapping };
}

export interface FieldGroup {
  group: "entry" | "main" | "other";
  fields: Array<{ value: DiaryField; label: string }>;
}

/** What a column can be read as. Alcohol is offered only to a user who tracks it. */
export function fieldGroups(setup: MealImportSetup): FieldGroup[] {
  return [
    { group: "entry", fields: DIARY_BASE_FIELDS.map((value) => ({ value, label: DIARY_FIELD_LABELS[value] })) },
    { group: "main", fields: HEADLINE_NUTRIENTS.filter((nutrient) => nutrient.key !== "alcoholG" || setup.alcoholTracking).map((nutrient) => ({ value: nutrient.key, label: `${nutrient.label} (${nutrient.unit})` })) },
    { group: "other", fields: OTHER_NUTRIENTS.map((nutrient) => ({ value: nutrient.code, label: `${nutrient.label} (${nutrient.unit})` })) },
  ];
}

/** Why nothing can be imported as the file is read now; null when something can. */
export function notUsableReason(preview: DiaryPreview): "empty" | "date" | "name" | "figures" | "none" | null {
  if (preview.usable) return null;
  if (preview.columns.length === 0 || preview.file.dataLines === 0) return "empty";
  const mapped = new Set(preview.columns.flatMap((column) => column.field ?? []));
  if (!mapped.has("date")) return "date";
  if (!mapped.has("name") && !mapped.has("mealType") && !mapped.has("mealName")) return "name";
  const entry = new Set<string>(DIARY_BASE_FIELDS);
  if (![...mapped].some((field) => !entry.has(field))) return "figures";
  return "none";
}

/**
 * The reader's notes that are worth showing as they are. Those that tell an assistant
 * which argument to set are left out: the view says the same with its own controls.
 */
export const userNotes = (preview: DiaryPreview): string[] =>
  preview.notes.filter((note) => !/\b(dateOrder|energyUnit|energyKcal|mealType|mapping)\b|have no time of day|without an energy figure|exact cop(y|ies)|marked as deleted|with sums|no entries to import|file is empty/.test(note));

/** A meal in a few words, to check that the file was understood. A figure no item has is absent; one only some items have is marked partial. */
export interface MealBrief {
  line: number;
  date: string;
  time: string | null;
  mealType: string | null;
  name: string | null;
  totalsOnly: boolean;
  items: string[];
  moreItems: number;
  figures: Array<{ key: string; value: number | null; partial: boolean }>;
}

export function briefMeal(meal: ImportMeal, setup: MealImportSetup): MealBrief {
  const keys = HEADLINE_KEYS.filter((key) => key !== "alcoholG" || setup.alcoholTracking);
  const main = new Set<string>(["energyKcal", "proteinG", "carbsG", "fatG"]);
  return {
    line: meal.line,
    date: meal.date,
    time: meal.time ?? null,
    mealType: meal.mealType ?? null,
    name: meal.name ?? null,
    totalsOnly: meal.totalsOnly === true,
    items: meal.items.slice(0, 4).map((item) => `${item.name}${item.quantity == null ? "" : ` (${item.quantity}${item.unit ? ` ${item.unit}` : ""})`}`),
    moreItems: Math.max(meal.items.length - 4, 0),
    figures: keys.flatMap((key): MealBrief["figures"] => {
      const known = meal.items.flatMap((item) => item[key] ?? []);
      // The four main figures are always listed, missing ones as missing; the others only where the file has them.
      if (known.length === 0) return main.has(key) ? [{ key, value: null, partial: false }] : [];
      return [{ key, value: Number(known.reduce((sum, value) => sum + value, 0).toFixed(1)), partial: known.length < meal.items.length }];
    }),
  };
}

/** The parts a file is sent in: by date, as chunkImportMeals cuts them, and smaller where the meals are long. */
export function planParts(meals: ImportMeal[]): { chunks: ImportMeal[][]; splitDates: string[] } {
  if (meals.length === 0) return { chunks: [], splitDates: [] };
  const perMeal = JSON.stringify(meals).length / meals.length;
  const size = Math.max(5, Math.min(IMPORT_MEALS_PER_CALL, Math.floor(MAX_CALL_CHARS / perMeal)));
  return chunkImportMeals(meals, size);
}

export interface LineNote {
  line: number;
  text: string;
}

/** What preview_meal_import said about the parts, added up. */
export interface CheckTally {
  fresh: number;
  already: number;
  deletedEarlier: number;
  problemCount: number;
  problems: LineNote[];
}
export const EMPTY_CHECK: CheckTally = { fresh: 0, already: 0, deletedEarlier: 0, problemCount: 0, problems: [] };

const count = (value: unknown): number => (isNumber(value) && value >= 0 ? Math.floor(value) : 0);

export function addCheck(tally: CheckTally, answer: unknown): CheckTally {
  const result = isRecord(answer) ? answer : {};
  const problems = Array.isArray(result.mealProblems) ? result.mealProblems.flatMap((entry) => (isRecord(entry) && isNumber(entry.line) && typeof entry.problem === "string" ? [{ line: entry.line, text: entry.problem }] : [])) : [];
  return {
    fresh: tally.fresh + count(result.wouldImport),
    already: tally.already + count(result.alreadyImported),
    deletedEarlier: tally.deletedEarlier + count(result.deletedEarlier),
    problemCount: tally.problemCount + count(result.mealsWithProblems),
    problems: [...tally.problems, ...problems].slice(0, LISTED),
  };
}

export interface RowNote extends LineNote {
  status: string;
}

/** What import_meals said about the parts, added up. */
export interface ImportTally {
  imported: number;
  already: number;
  deletedEarlier: number;
  notSaved: number;
  /** Meals that were not imported, with the tool's reason where it gave one. */
  rows: RowNote[];
  from: string | null;
  to: string | null;
  importId: string | null;
  changeIds: number[];
}
export const EMPTY_IMPORT: ImportTally = { imported: 0, already: 0, deletedEarlier: 0, notSaved: 0, rows: [], from: null, to: null, importId: null, changeIds: [] };

const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

export function addImport(tally: ImportTally, answer: unknown): ImportTally {
  const result = isRecord(answer) ? answer : {};
  const rows = Array.isArray(result.rows)
    ? result.rows.flatMap((entry) => (isRecord(entry) && isNumber(entry.line) && typeof entry.status === "string" && entry.status !== "imported" ? [{ line: entry.line, status: entry.status, text: typeof entry.problem === "string" ? entry.problem : "" }] : []))
    : [];
  const changeId = isNumber(result.changeId) ? result.changeId : null;
  return {
    imported: tally.imported + count(result.imported),
    already: tally.already + count(result.alreadyImported),
    deletedEarlier: tally.deletedEarlier + count(result.deletedEarlier),
    notSaved: tally.notSaved + count(result.failed) + count(result.notSaved),
    rows: [...tally.rows, ...rows].slice(0, LISTED * 4),
    from: isDate(result.from) && (tally.from === null || result.from < tally.from) ? result.from : tally.from,
    to: isDate(result.to) && (tally.to === null || result.to > tally.to) ? result.to : tally.to,
    // The first part that saves something opens the import; the later parts are sent with its id.
    importId: tally.importId ?? (typeof result.importId === "string" ? result.importId : null),
    changeIds: changeId === null || tally.changeIds.includes(changeId) ? tally.changeIds : [...tally.changeIds, changeId],
  };
}

export type RunPhase = "checking" | "check_interrupted" | "checked" | "importing" | "stopped" | "interrupted" | "done" | "refused";

/** One pass over the file's parts: first the check, then, when the user confirms, the import. */
export interface Run {
  phase: RunPhase;
  parts: number;
  /** Parts answered in the pass that is running or ran last. */
  partsDone: number;
  splitDates: string[];
  check: CheckTally;
  result: ImportTally;
  /** The tool's refusal, or what went wrong on the way. */
  message: string | null;
  /** True once a part of the import was sent. */
  wrote: boolean;
  stopAsked: boolean;
  /** The note about the outcome, and whether the host took it for the model. */
  note: { text: string; sent: boolean } | null;
}

/** The outcome in words for the model. English, like every tool's text; it holds counts and line numbers, no food. */
export function modelNote(run: Run, appName: string | null): string {
  const { result } = run;
  const state =
    run.phase === "done"
      ? "finished"
      : run.phase === "stopped"
        ? `was stopped by the user after ${run.partsDone} of ${run.parts} parts`
        : run.phase === "refused"
          ? `ended after ${run.partsDone} of ${run.parts} parts, because Supabody answered: "${run.message ?? ""}"`
          : `is waiting after ${run.partsDone} of ${run.parts} parts`;
  const lines = result.rows.filter((row) => row.status === "failed" || row.status === "not_saved").map((row) => row.line);
  const parts = [
    `The food diary import the user ran in the Supabody importer${appName ? ` (file from ${appName})` : ""} ${state}.`,
    `${result.imported} ${result.imported === 1 ? "meal was" : "meals were"} imported${result.from && result.to ? `, dated ${result.from} to ${result.to}` : ""}; ${result.already} were already in Supabody${result.deletedEarlier ? `; ${result.deletedEarlier} had been deleted earlier and stay deleted` : ""}; ${result.notSaved} could not be saved${lines.length ? ` (file lines ${lines.slice(0, 20).join(", ")}${lines.length > 20 ? " and more" : ""})` : ""}.`,
    result.changeIds.length
      ? `${result.changeIds.length === 1 ? `changeId ${result.changeIds[0]}` : `changeIds ${result.changeIds.join(", ")}`}: undo_change with ${result.changeIds.length === 1 ? "it" : "each"} removes every meal this import saved.`
      : "Nothing was saved, so there is nothing to undo.",
    "Do not import the same file again unless the user asks.",
  ];
  return parts.join(" ");
}

/** What the assistant's own preview_meal_import call returned, as far as the view shows it when the file's text did not arrive. */
export interface ServerPreview {
  appName: string | null;
  meals: number | null;
  days: number | null;
  from: string | null;
  to: string | null;
  wouldImport: number;
  alreadyImported: number;
  linesWithProblems: number;
}

export function readServerPreview(value: unknown): ServerPreview | null {
  if (!isRecord(value) || typeof value.usable !== "boolean" || !isNumber(value.wouldImport)) return null;
  const found = isRecord(value.found) ? value.found : {};
  return {
    appName: value.appDetected === false ? null : typeof value.appName === "string" ? value.appName : null,
    meals: isNumber(found.meals) ? found.meals : null,
    days: isNumber(found.days) ? found.days : null,
    from: isDate(found.from) ? found.from : null,
    to: isDate(found.to) ? found.to : null,
    wouldImport: count(value.wouldImport),
    alreadyImported: count(value.alreadyImported),
    linesWithProblems: count(value.linesWithProblems),
  };
}
