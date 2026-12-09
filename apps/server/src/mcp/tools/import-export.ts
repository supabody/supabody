import {
  CSV_DELIMITERS, CsvFileError, type DiaryPreview, HEADLINE_KEYS, IMPORT_APPS, IMPORT_APP_NAMES, IMPORT_MEALS_PER_CALL, type ImportApp, type ImportMeal, type MealType, checkImportMeal, importMealSchema, importSource,
  readDiaryCsv,
} from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { EXPORT_FILE_NOTES } from "../../api/export-csv-files.js";
import { auditLog } from "../../db/schema/index.js";
import { type KnownMeal, addToMealImport, findMealsByIds, findMealsByKeys, getMealImport, openMealImport, undoMealImport } from "../../ingest/nutrition-import.js";
import { DuplicateEntryError, createMeal } from "../../ingest/nutrition.js";
import { importKey, importedItems, importedTime } from "../../nutrition/meal-import.js";
import { type ToolContext, ToolError, audit, defineTool } from "../context.js";
import { mealImportSetup } from "./meal-import-start.js";
import { ESTIMATE, compact, needNutritionConsent, uuid } from "./nutrition-shared.js";

/** About how much CSV text one call takes: some 2000 lines of a typical export. */
export const IMPORT_CSV_MAX_CHARS = 200_000;
/** How many meals one call writes from CSV text. A longer file is sent in parts. */
export const IMPORT_CSV_MEALS_PER_CALL = 500;
const PROBLEMS_SHOWN = 40;
const SAMPLE_SHOWN = 5;

const sourceInput = {
  csv: z
    .string()
    .optional()
    .describe(
      `The text of a CSV file exported from another app, header line included, exactly as it is in the file (up to ${IMPORT_CSV_MAX_CHARS} characters). Supabody reads it itself, so do not reformat, translate or re-type the rows. ` +
        "For a longer file send parts: each part starts with the header line and is cut between two days, never inside one; give lineOffset so reported lines match the file.",
    ),
  meals: z.array(importMealSchema).optional().describe(`Instead of csv: up to ${IMPORT_MEALS_PER_CALL} meals already in Supabody's shape, e.g. from data the user typed out. Each meal is checked on its own.`),
  app: z.enum(IMPORT_APPS).optional().describe("The app the data comes from, when the user says. Detected from the columns when left out; \"other\" for anything else. It is recorded as the source of every imported figure."),
  mapping: z
    .record(z.string(), z.union([z.number().int().min(0), z.string(), z.null()]))
    .optional()
    .describe("With csv: corrections to the column mapping the preview proposed. Field name to the column's header text or position (0 = first), or null to leave the field out, e.g. {\"date\": \"Logged\", \"sodiumMg\": null}. Fields are those the preview lists."),
  dateOrder: z.enum(["ymd", "dmy", "mdy"]).optional().describe("With csv: how the file writes dates, when the preview says the order of day and month is not certain. Ask the user; do not guess."),
  energyUnit: z.enum(["kcal", "kJ"]).optional().describe("With csv: the unit of the energy column, when the preview read it wrongly."),
  decimalComma: z.boolean().optional().describe("With csv: true when numbers are written like 12,5. Detected when left out."),
  delimiter: z.enum(CSV_DELIMITERS).optional().describe("With csv: the character between cells. Detected when left out."),
  grouping: z.enum(["meals", "lines"]).optional().describe("With csv: \"meals\" (default) makes one meal with items from the food lines of one meal on one day; \"lines\" makes every line a meal of its own."),
  lineOffset: z.number().int().min(0).optional().describe("With csv, for a later part of a long file: how many lines of the file come before this part's first data line, minus one for the repeated header."),
};
type SourceInput = z.infer<z.ZodObject<typeof sourceInput>>;

type RowStatus = "new" | "duplicate" | "deleted_earlier" | "failed";
interface Row {
  meal: ImportMeal;
  status: RowStatus;
  /** For a failed row: what is wrong and what to send instead. */
  problem?: string;
  /** The stored meal a duplicate matches. */
  known?: KnownMeal;
  key: string;
  usedProfileZone: boolean;
}

interface Prepared {
  app: ImportApp;
  /** Set when the input was CSV text. */
  preview: DiaryPreview | null;
  rows: Row[];
}

/** Reads the input, checks every meal on its own and looks up which ones are already stored. Writes nothing. */
async function prepare(ctx: ToolContext, input: SourceInput): Promise<Prepared> {
  if ((input.csv === undefined) === (input.meals === undefined)) throw new ToolError("Give either csv (the text of the exported file) or meals, not both.");
  let preview: DiaryPreview | null = null;
  let meals: ImportMeal[];
  if (input.csv !== undefined) {
    if (input.csv.length > IMPORT_CSV_MAX_CHARS) {
      throw new ToolError(`The csv text has ${input.csv.length} characters; one call takes up to ${IMPORT_CSV_MAX_CHARS}. Send the file in parts: repeat the header line at the top of each part, cut between two days, and give lineOffset.`);
    }
    try {
      preview = readDiaryCsv(input.csv, {
        app: input.app, mapping: input.mapping, dateOrder: input.dateOrder, energyUnit: input.energyUnit, decimalComma: input.decimalComma, delimiter: input.delimiter, grouping: input.grouping,
        lineOffset: input.lineOffset,
      });
    } catch (error) {
      if (error instanceof CsvFileError) throw new ToolError(error.message);
      throw error;
    }
    meals = preview.meals;
  } else {
    meals = input.meals!;
    if (meals.length === 0 || meals.length > IMPORT_MEALS_PER_CALL) throw new ToolError(`One call takes 1 to ${IMPORT_MEALS_PER_CALL} meals; this one has ${meals.length}. Send the rest in further calls, with the importId this tool returns, keeping the meals of one day in one call.`);
  }
  const occurrences = new Map<string, number>();
  const rows = meals.map((meal): Row => {
    const base = { meal, key: "", usedProfileZone: false };
    const problem = checkImportMeal(meal, ctx.today);
    if (problem) return { ...base, status: "failed", problem };
    const time = importedTime(meal, ctx.profile.timeZone);
    if (typeof time === "string") return { ...base, status: "failed", problem: time };
    const first = importKey(meal, 0);
    const occurrence = occurrences.get(first) ?? 0;
    occurrences.set(first, occurrence + 1);
    return { ...base, status: "new", key: importKey(meal, occurrence), usedProfileZone: time.usedProfileZone };
  });
  const valid = rows.filter((row) => row.status === "new");
  const [byKey, byId] = await Promise.all([
    findMealsByKeys(ctx.db, ctx.userId, valid.map((row) => row.key)),
    findMealsByIds(ctx.db, ctx.userId, [...new Set(valid.flatMap((row) => row.meal.sourceMealId?.toLowerCase() ?? []))]),
  ]);
  for (const row of valid) {
    // A meal from a Supabody export that is still there is that meal, whatever was edited since.
    const known = (row.meal.sourceMealId ? byId.get(row.meal.sourceMealId.toLowerCase()) : undefined) ?? byKey.get(row.key);
    if (!known) continue;
    row.known = known;
    row.status = known.deleted ? "deleted_earlier" : "duplicate";
  }
  return { app: input.app ?? preview?.app ?? "other", preview, rows };
}

const one = (value: number) => Number(value.toFixed(1));

/** A meal in a few words, for checking that the file was understood. */
function brief(meal: ImportMeal) {
  const figures = Object.fromEntries(HEADLINE_KEYS.flatMap((key) => {
    const known = meal.items.flatMap((item) => item[key] ?? []);
    return known.length ? [[key, one(known.reduce((sum, value) => sum + value, 0))]] : [];
  }));
  return compact({
    line: meal.line, date: meal.date, time: meal.time, mealType: meal.mealType, name: meal.name,
    items: meal.totalsOnly ? null : meal.items.slice(0, 6).map((item) => `${item.name}${item.quantity == null ? "" : ` (${item.quantity}${item.unit ? ` ${item.unit}` : ""})`}`),
    moreItems: !meal.totalsOnly && meal.items.length > 6 ? meal.items.length - 6 : null,
    totalsOnly: meal.totalsOnly ? true : null,
    figures,
  });
}

function fileProblems(preview: DiaryPreview | null) {
  if (!preview || preview.problems.length === 0) return {};
  return {
    linesWithProblems: preview.problems.length,
    problems: preview.problems.slice(0, PROBLEMS_SHOWN).map((problem) => ({ line: problem.line, problem: problem.message })),
    ...(preview.problems.length > PROBLEMS_SHOWN ? { problemsNote: `Only the first ${PROBLEMS_SHOWN} are listed.` } : {}),
  };
}

function zoneNotes(ctx: ToolContext, rows: Row[]): string[] {
  const relied = rows.filter((row) => row.usedProfileZone && row.meal.time !== undefined).length;
  if (relied === 0 || ctx.profile.timeZone !== "UTC") return [];
  return [`The user's time zone in Supabody is UTC. If they do not live on UTC, the times of day of ${relied} ${relied === 1 ? "meal" : "meals"} will be stored against the wrong zone (the dates stay right). They can set their time zone in Supabody under Settings → Profile first.`];
}

export function registerImportExportTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "preview_meal_import",
    title: "Preview a food diary import",
    description:
      "First step of bringing a food diary over from another app (MyFitnessPal, Cronometer, Lose It!, MacroFactor or any CSV export). Give the file's text as \"csv\"; nothing is saved. " +
      "Returns which app the file looks like, how each column was understood, how dates and energy were read, how many meals would be imported, which are already in Supabody, the lines that cannot be imported with the reason, and a few meals to check. " +
      "Show the user the summary and anything under \"notes\", fix the mapping or settings if something was read wrongly (call again with mapping, dateOrder or energyUnit), and when the user agrees call import_meals with the same arguments. " +
      "Figures the file does not have stay missing; nothing is estimated. " + ESTIMATE,
    access: "read",
    // The importer checks each part of a file it read itself with this tool, before the user confirms.
    widget: { key: "meal-import", callableBy: "model_and_widget", data: async () => ({ setup: mealImportSetup(ctx) }) },
    input: sourceInput,
    run: async (input) => {
      const { app, preview, rows } = await prepare(ctx, input);
      const count = (status: RowStatus) => rows.filter((row) => row.status === status).length;
      const fresh = rows.filter((row) => row.status === "new");
      const failed = rows.filter((row) => row.status === "failed");
      const known = rows.filter((row) => row.status === "duplicate" || row.status === "deleted_earlier");
      const needsDateOrder = preview !== null && preview.usable && !preview.settings.dateOrderCertain && preview.settings.dateOrder !== "ymd";
      return {
        usable: preview ? preview.usable : fresh.length > 0,
        app,
        appName: IMPORT_APP_NAMES[app],
        ...(preview
          ? {
              appDetected: preview.app !== null,
              file: preview.file,
              columns: preview.columns.map((column) => compact({ index: column.index, header: column.header, readAs: column.field, example: column.example?.slice(0, 40) })),
              settings: preview.settings,
              found: preview.counts,
              skipped: preview.skipped,
            }
          : {}),
        wouldImport: fresh.length,
        alreadyImported: count("duplicate"),
        ...(count("deleted_earlier") ? { deletedEarlier: count("deleted_earlier"), deletedEarlierNote: "These meals were imported or logged before and then deleted; they stay deleted. list_changes shows the deletions." } : {}),
        ...(known.length ? { alreadyThereLines: known.slice(0, PROBLEMS_SHOWN).map((row) => row.meal.line) } : {}),
        ...(failed.length ? { mealsWithProblems: failed.length, mealProblems: failed.slice(0, PROBLEMS_SHOWN).map((row) => ({ line: row.meal.line, problem: row.problem })) } : {}),
        ...fileProblems(preview),
        sample: fresh.slice(0, SAMPLE_SHOWN).map((row) => brief(row.meal)),
        notes: [...(preview?.notes ?? []), ...zoneNotes(ctx, fresh)],
        next: needsDateOrder
          ? "Ask the user whether the dates are day/month/year or month/day/year, then call this tool again with dateOrder. import_meals refuses this file until dateOrder is given."
          : fresh.length
            ? `If the user agrees, call import_meals with the same arguments.${preview && preview.meals.length > IMPORT_CSV_MEALS_PER_CALL ? ` It writes up to ${IMPORT_CSV_MEALS_PER_CALL} meals per call, so send this file in parts cut between days.` : ""}`
            : "Nothing new would be imported.",
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "import_meals",
    title: "Import a food diary",
    description:
      "Writes meals from another app's food diary into Supabody, after preview_meal_import and the user's agreement. Takes the same arguments as the preview: the file's text as \"csv\" (with the mapping and settings that were previewed), or \"meals\". " +
      `One call writes up to ${IMPORT_CSV_MEALS_PER_CALL} meals from csv or ${IMPORT_MEALS_PER_CALL} given as meals; for more, call again with the importId from the first result so that it stays one import. ` +
      "Every meal is checked on its own: the good ones are saved and each of the others is reported with its line and what is wrong. A meal that is already there is skipped, so sending the same file or the same call again is safe, also after the user changed their time zone. " +
      "Figures the file does not have stay missing (never zero), and every imported figure is marked as coming from that app. The result has one changeId for the whole import: undo_change with it removes every meal the import wrote. " + ESTIMATE,
    access: "write",
    // The one write a widget may make: see WIDGET_WRITE_TOOLS in mcp/widgets.ts.
    calledFromWidget: "meal-import",
    input: {
      ...sourceInput,
      importId: uuid.optional().describe("To continue an import over several calls: the importId an earlier call returned. Leave out to start a new import."),
      onProblem: z.enum(["skip", "stop"]).optional().describe("skip (default): save the meals that are fine and report the others. stop: save nothing if any meal or line has a problem."),
      expectedCount: z.number().int().min(0).optional().describe("With meals: how many meals this call should hold, counted from the source. A mismatch refuses the call, which catches a dropped or repeated row."),
      expectedEnergyKcal: z.number().min(0).optional().describe("With meals: the sum of energy over this call's meals, taken from the source. A mismatch refuses the call."),
    },
    run: async (input) => {
      needNutritionConsent(ctx);
      if (input.meals) {
        if (input.expectedCount !== undefined && input.expectedCount !== input.meals.length) {
          throw new ToolError(`expectedCount is ${input.expectedCount} but ${input.meals.length} meals were sent. Count the meals of this call again from the source; nothing was saved.`);
        }
        if (input.expectedEnergyKcal !== undefined) {
          const sent = input.meals.reduce((sum, meal) => sum + meal.items.reduce((part, item) => part + (item.energyKcal ?? 0), 0), 0);
          if (Math.abs(sent - input.expectedEnergyKcal) > Math.max(1, input.expectedEnergyKcal * 0.005)) {
            throw new ToolError(`expectedEnergyKcal is ${input.expectedEnergyKcal} but the meals sent add up to ${one(sent)} kcal. A row was dropped, repeated or changed; rebuild this call from the source. Nothing was saved.`);
          }
        }
      }
      const existing = input.importId ? await getMealImport(db, userId, input.importId) : null;
      if (input.importId && !existing) throw new ToolError("No import with that importId. Leave importId out to start a new import.");
      if (existing?.undoneAt) throw new ToolError("That import was undone, so it takes no more meals. Leave importId out to start a new import.");

      const { app: detected, preview, rows } = await prepare(ctx, input);
      const app = existing?.app ?? detected;
      if (preview && !preview.usable && preview.problems.length === 0) throw new ToolError(`Nothing in this file can be imported. ${preview.notes.join(" ")}`);
      if (preview && !preview.settings.dateOrderCertain && preview.settings.dateOrder !== "ymd") {
        throw new ToolError("The dates in this file can be read day/month/year or month/day/year, and guessing wrong would put meals on the wrong days. Ask the user which it is and call again with dateOrder. Nothing was saved.");
      }
      const fresh = rows.filter((row) => row.status === "new");
      if (preview && fresh.length > IMPORT_CSV_MEALS_PER_CALL) {
        throw new ToolError(`This text holds ${fresh.length} new meals; one call writes up to ${IMPORT_CSV_MEALS_PER_CALL}. Send the file in parts: repeat the header line at the top of each part, cut between two days, give lineOffset, and pass the importId of the first result to the later calls. Nothing was saved.`);
      }
      const failed = rows.filter((row) => row.status === "failed");
      const stop = input.onProblem === "stop" && (failed.length > 0 || (preview?.problems.length ?? 0) > 0);

      const written = new Map<Row, string>();
      const lost = new Set<Row>();
      let importId = existing?.id ?? null;
      if (!stop) {
        for (const row of fresh) {
          const time = importedTime(row.meal, ctx.profile.timeZone);
          if (typeof time === "string") continue;
          importId ??= (await openMealImport(db, userId, app)).id;
          try {
            const record = await createMeal(db, userId, {
              at: time.at, timeZone: time.timeZone, name: row.meal.name?.trim() || null, mealType: (row.meal.mealType as MealType | undefined) ?? "other", note: row.meal.note?.trim() || null,
              itemised: !row.meal.totalsOnly, items: importedItems(row.meal, app), idempotencyKey: row.key, importId,
            });
            written.set(row, record.id);
          } catch (error) {
            // The same call arrived twice at once and the other one wrote this meal.
            if (error instanceof DuplicateEntryError) row.status = "duplicate";
            else {
              console.error("[mcp] import_meals could not save a meal", error);
              lost.add(row);
            }
          }
        }
      }

      let changeId: number | null = null;
      if (importId && written.size > 0) {
        const total = await addToMealImport(db, importId, written.size);
        const after = { app, meals: total };
        const [earlier] = await db
          .select({ id: auditLog.id })
          .from(auditLog)
          .where(and(eq(auditLog.userId, userId), eq(auditLog.entityType, "meal_import"), eq(auditLog.entityId, importId), isNull(auditLog.undoneAt)))
          .orderBy(desc(auditLog.id))
          .limit(1);
        // One change per import, however many calls it took: one undo takes all of it back.
        if (earlier) {
          await db.update(auditLog).set({ after }).where(eq(auditLog.id, earlier.id));
          changeId = earlier.id;
        } else changeId = await audit(ctx, { tool: "import_meals", entityType: "meal_import", entityId: importId, action: "create", after });
      }

      const status = (row: Row) =>
        written.has(row) ? "imported" : lost.has(row) ? "failed" : row.status === "new" ? "not_saved" : row.status === "duplicate" ? "already_imported" : row.status;
      const describe = (row: Row) =>
        compact({
          line: row.meal.line,
          status: status(row),
          id: written.get(row) ?? row.known?.id,
          problem: lost.has(row) ? "Supabody could not save this meal. Send it again; meals already imported are skipped." : row.problem,
        });
      const count = (wanted: string) => rows.filter((row) => status(row) === wanted).length;
      const days = [...written.keys()].map((row) => row.meal.date).sort();
      const alcoholHidden = !ctx.profile.alcoholTracking && [...written.keys()].some((row) => row.meal.items.some((item) => (item.alcoholG ?? 0) > 0));
      return {
        saved: written.size > 0,
        ...(importId && changeId ? { importId, changeId } : {}),
        app,
        source: importSource(app),
        imported: written.size,
        alreadyImported: count("already_imported"),
        ...(count("deleted_earlier") ? { deletedEarlier: count("deleted_earlier") } : {}),
        failed: count("failed"),
        ...(stop ? { notSaved: count("not_saved") } : {}),
        ...(days.length ? { from: days[0], to: days.at(-1) } : {}),
        // Every meal when they were sent as meals; from a file only the ones that were not imported.
        rows: rows.filter((row) => !preview || !written.has(row)).slice(0, preview ? PROBLEMS_SHOWN * 2 : undefined).map(describe),
        ...fileProblems(preview),
        notes: [
          ...(stop ? ["Nothing was saved, because onProblem is \"stop\" and some meals or lines have problems."] : []),
          ...(preview?.notes ?? []),
          ...zoneNotes(ctx, [...written.keys()]),
          ...(alcoholHidden ? ["Alcohol figures were saved, but alcohol tracking is off for this user, so they are not shown. set_alcohol_tracking switches it on."] : []),
          ...(count("deleted_earlier") ? ["Some meals were in Supabody before and were deleted; they stay deleted."] : []),
        ],
        ...(changeId
          ? { next: `To take this import back, call undo_change with changeId ${changeId}: it removes every meal the import wrote, in all its calls. To send more of the same file, pass importId ${importId}.` }
          : failed.length || preview?.problems.length
            ? { next: "Correct what is listed and send those meals again; meals already imported are skipped." }
            : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "export_data",
    title: "How to export all data",
    description:
      "Tells where the user can download everything Supabody stores about them, and what the download holds. Use it when the user asks to export, back up or take away their data. " +
      "It returns instructions, not a link or the data: a link to all of a person's health data does not belong in a chat, so the download is made by the user, signed in, in the Supabody web app.",
    access: "read",
    input: {},
    run: async () => ({
      where: "In the Supabody web app: open \"Privacy and data\" and use \"Download your data\". The user has to be signed in; the download starts at once and nothing is sent by email.",
      formats: [
        { name: "CSV files (ZIP)", for: "Spreadsheets and other apps. One CSV file per kind of record and a README.txt that explains every file and column." },
        { name: "JSON", for: "Programs. One file with the same data." },
      ],
      holds: "The account and profile, consents, connections (without keys or tokens), workouts with their recordings, sleep, daily values and measurements, meals with every item and where each figure came from, water, saved meals, custom foods, planned meals, goals, the training plan, notes, and the record of changes made by assistants.",
      csvFiles: EXPORT_FILE_NOTES,
      importingBack: "food_diary.csv in the ZIP is the food diary as one table. preview_meal_import and import_meals read it back, into this or another Supabody account.",
      note: "Deleting the account is on the same page. Neither can be done through an assistant.",
    }),
  });
}

/** Undoes an import: every meal it wrote is removed. Returns false for changes that are not imports. */
export async function revertMealImport(ctx: ToolContext, change: typeof auditLog.$inferSelect): Promise<boolean> {
  if (change.entityType !== "meal_import") return false;
  await undoMealImport(ctx.db, ctx.userId, change.entityId);
  return true;
}
