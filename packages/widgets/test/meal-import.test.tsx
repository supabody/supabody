import { readFileSync } from "node:fs";
import path from "node:path";
import type { ImportMeal } from "@supabody/shared/diary";
import { IMPORT_MEALS_PER_CALL } from "@supabody/shared/diary";
import type { MealImportSetup } from "@supabody/shared/widgets";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readPrefs } from "../src/lib/host.js";
import { Screen, type ScreenActions, type ScreenState, widget } from "../src/widgets/meal-import/View.js";
import {
  DEFAULT_SETUP, EMPTY_CHECK, EMPTY_IMPORT, NO_CHOICES, type Run, addCheck, addImport, alcoholLeftOut, briefMeal, fromToolInput, modelNote, needsDateOrder, notUsableReason, planParts, readFile, readServerPreview, readSetup, userNotes,
  withColumn,
} from "../src/widgets/meal-import/model.js";
import { strings } from "../src/widgets/meal-import/strings.js";

/**
 * The importer drawn in each of its states, from CSV files and from recorded answers of
 * start_meal_import, preview_meal_import and import_meals (fixtures/, written by the
 * server's widget test). The browser test covers picking a file and the calls.
 */

const root = path.resolve(import.meta.dirname, "..");
const file = (name: string) => readFileSync(path.join(root, "fixtures", name), "utf8");
const recorded = (name: string) => JSON.parse(file(`${name}.json`)) as { structuredContent?: any; _meta?: Record<string, unknown>; isError?: boolean; content?: Array<{ text: string }> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- fixtures are read field by field

const SETUP: MealImportSetup = { blocked: null, alcoholTracking: false, timeZone: "Europe/Helsinki" };
const never = () => {
  throw new Error("nothing is pressed in a drawing");
};
const ACTIONS: ScreenActions = { chooseFile: never, changeChoices: never, check: never, cancelCheck: never, confirmImport: never, stop: never, resume: never, backToReview: never, startOver: never };
const BASE: ScreenState = { setup: SETUP, canCallTools: true, file: null, reading: false, fileError: null, choices: NO_CHOICES, preview: null, serverPreview: null, run: null };

const draw = (state: Partial<ScreenState>) => renderToStaticMarkup(<Screen state={{ ...BASE, ...state }} actions={ACTIONS} />).replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const buttons = (markup: string) => [...markup.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((match) => match[1]!.replace(/<[^>]+>/g, ""));
const read = (name: string, choices = NO_CHOICES, setup = SETUP) => {
  const outcome = readFile(file(name), choices, setup);
  if ("error" in outcome) throw new Error(outcome.error);
  return outcome.preview;
};
const RUN: Run = { phase: "checked", parts: 2, partsDone: 0, splitDates: [], check: EMPTY_CHECK, result: EMPTY_IMPORT, message: null, wrote: false, stopAsked: false, note: null };

describe("the importer's words", () => {
  it("advise, score and judge nothing", () => {
    const values = (value: unknown): string[] => (typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(values) : []);
    const words = values(strings).join(" | ").toLowerCase();
    for (const banned of ["should", "good", "bad", "great", "well done", "healthy", "unhealthy", "too much", "too little", "score", "cheat", "failed", "warning", "recommend", "try to", "keep it up", "on track"]) {
      expect(new RegExp(`\\b${banned}\\b`).test(words), banned).toBe(false);
    }
  });
});

describe("before a file", () => {
  it("accepts the results of the two tools it is shown with, and nothing else", () => {
    expect(widget.accepts(recorded("meal-import-start").structuredContent)).toBe(true);
    expect(widget.accepts(recorded("meal-import-preview-csv").structuredContent)).toBe(true);
    expect(widget.accepts(recorded("meal-import-result").structuredContent)).toBe(false);
    expect(widget.accepts({ something: "else" })).toBe(false);
  });

  it("reads what the server says about the user, and assumes the least without it", () => {
    expect(readSetup(recorded("meal-import-start").structuredContent.setup)).toEqual({ blocked: null, alcoholTracking: false, timeZone: "UTC" });
    expect(readSetup(readPrefs(recorded("meal-import-preview-csv")._meta).extra.setup)).toEqual({ blocked: null, alcoholTracking: false, timeZone: "UTC" });
    expect(readSetup(undefined)).toBeNull();
    expect(DEFAULT_SETUP).toEqual({ blocked: null, alcoholTracking: false, timeZone: "UTC" });
  });

  it("offers a file from the device and says nothing is saved yet", () => {
    const markup = draw({});
    expect(markup).toContain('type="file"');
    expect(text(markup)).toContain("Nothing is saved until you press the import button.");
    expect(buttons(markup)).toEqual([]);
  });

  it("shows the tool's own message and offers nothing when the connection cannot save", () => {
    const blocked = readSetup(recorded("meal-import-start-blocked").structuredContent.setup)!;
    const markup = draw({ setup: blocked });
    expect(text(markup)).toContain("This connection is read-only. To change data, the user needs to reconnect Supabody and allow changes.");
    expect(markup).not.toContain("<input");
    expect(buttons(markup)).toEqual([]);
    // Also with a file already read: a blocked connection shows nothing to act on.
    expect(buttons(draw({ setup: blocked, preview: read("diary-servings.csv") }))).toEqual([]);
  });

  it("offers nothing where the host relays no tool calls, and says what to do instead", () => {
    const markup = draw({ canCallTools: false });
    expect(text(markup)).toContain("Ask your assistant to import it instead");
    expect(markup).not.toContain("<input");
  });

  it("names a file that is too large or not text, and keeps the picker", () => {
    const markup = draw({ fileError: "This is not a text file. If it is a spreadsheet (.xlsx or .xls), save it as CSV first." });
    expect(markup).toMatch(/role="alert"[^>]*>\s*This is not a text file/);
    expect(markup).toContain('type="file"');
    expect(strings.tooLarge).toMatch(/Split it into parts/);
    expect(readFile("PK\u0003\u0004\u0000binary", NO_CHOICES, SETUP)).toEqual({ error: expect.stringMatching(/not a text file/) });
    expect(readFile(`a,b\n${"x".repeat(3000)},1\n`, NO_CHOICES, SETUP)).toEqual({ error: expect.stringMatching(/longer than 2000 characters/) });
  });

  it("shows the assistant's summary when the text of its file did not arrive, and still asks for the file", () => {
    const server = readServerPreview(recorded("meal-import-preview-csv").structuredContent)!;
    expect(server).toMatchObject({ meals: 2, wouldImport: 2, alreadyImported: 0, from: "2026-03-10" });
    const markup = draw({ serverPreview: server });
    expect(text(markup)).toContain("the text of the file did not reach this view");
    expect(markup).toContain('type="file"');
    expect(buttons(markup)).toEqual([]);
  });

  it("takes the file and the settings of the assistant's call, and drops what is not a setting", () => {
    const passed = fromToolInput({ csv: file("diary-ambiguous.csv"), dateOrder: "dmy", energyUnit: "calories", mapping: { note: "Meal", date: 0, fatG: null, proteinG: { column: 2 } }, importId: "x", onProblem: "stop" })!;
    expect(passed.choices).toMatchObject({ dateOrder: "dmy", mapping: { note: "Meal", date: 0, fatG: null } });
    expect(passed.choices.energyUnit).toBeUndefined();
    expect(Object.keys(passed.choices.mapping)).toEqual(["note", "date", "fatG"]);
    expect(fromToolInput({ meals: [] })).toBeNull();
    expect(fromToolInput(null)).toBeNull();
  });
});

describe("what was detected", () => {
  it("shows the app, each column and how it is read, the settings, the counts and a sample", () => {
    const preview = read("diary-servings.csv");
    const markup = draw({ preview, file: { name: "servings.csv", origin: "device" } });
    const shown = text(markup);
    expect(shown).toContain("File from this device · servings.csv");
    expect(shown).toContain("Written by Cronometer");
    expect(shown).toContain("Times of day are read in Europe/Helsinki");
    expect(shown).toContain("The header states the unit.");
    // Every column has its own control, set to what it was read as.
    expect([...markup.matchAll(/aria-label="Read column ([^"]+) as"/g)].map((match) => match[1])).toEqual(preview.columns.map((column) => column.header));
    expect(markup).toMatch(/aria-label="Read column Food Name as"[^>]*>.*?<option value="name" selected="">Food name<\/option>/s);
    expect(markup).toMatch(/aria-label="Read column Category as"[^>]*><option value="" selected="">Not imported<\/option>/);
    expect(markup).toMatch(/aria-pressed="true"[^>]*>Year first/);
    expect(markup).toMatch(/aria-pressed="true"[^>]*>kcal/);
    expect(markup).toMatch(/aria-pressed="true"[^>]*>Meals with items/);
    expect(shown).toMatch(/Meals 3 Food items 5 Days 2/);
    expect(shown).toContain("Oats, rolled, dry (60 g), Coffee, brewed (1 cup)");
    expect(shown).toContain("Mon, 2 Mar 2026 · 07:40 · Breakfast");
    expect(buttons(markup)).toContain("Check against Supabody");
    // Nothing here saves: the only actions are the check and another file.
    expect(buttons(markup).some((label) => /^Import/.test(label))).toBe(false);
  });

  it("names a missing figure as not recorded, marks a partial one, and never fills one in", () => {
    const preview = read("diary-servings.csv");
    const dinner = briefMeal(preview.meals[2]!, SETUP);
    expect(dinner.figures.find((figure) => figure.key === "energyKcal")).toEqual({ key: "energyKcal", value: 645, partial: false });
    expect(dinner.figures.find((figure) => figure.key === "proteinG")).toEqual({ key: "proteinG", value: null, partial: false });
    expect(dinner.figures.find((figure) => figure.key === "carbsG")).toEqual({ key: "carbsG", value: 3.8, partial: true });
    const shown = text(draw({ preview }));
    expect(shown).toContain("Protein not recorded");
    expect(shown).toContain("Carbohydrate at least 3.8 g");
    // What is sent has no figure where the file has none.
    expect(preview.meals[2]!.items[0]).not.toHaveProperty("proteinG");
    expect(JSON.stringify(preview.meals)).not.toContain("null");
  });

  it("never states a meal type the file does not give", () => {
    const outcome = readFile("Date,Time,Food,Calories\n2026-03-02,07:30,Porridge,300\n2026-03-02,19:30,Stew,600\n", NO_CHOICES, SETUP);
    if ("error" in outcome) throw new Error(outcome.error);
    expect(outcome.preview.meals.map((meal) => meal.mealType)).toEqual([undefined, undefined]);
    const shown = text(draw({ preview: outcome.preview }));
    expect(shown.match(/meal not stated/g)).toHaveLength(2);
    expect(shown).not.toMatch(/Breakfast|Dinner/);
  });

  it("leaves an alcohol column out while alcohol tracking is off, says so, and reads it once tracking is on", () => {
    const off = read("diary-servings.csv");
    expect(off.columns.find((column) => column.header === "Alcohol (g)")!.field).toBeNull();
    expect(alcoholLeftOut(off, SETUP)).toBe("Alcohol (g)");
    expect(JSON.stringify(off.meals)).not.toContain("alcoholG");
    const markup = draw({ preview: off });
    expect(text(markup)).toContain('The column "Alcohol (g)" holds alcohol. It is left out, because alcohol tracking is off in Supabody.');
    expect(markup).not.toContain('value="alcoholG"');
    expect(text(markup)).not.toMatch(/Alcohol \d/);
    // Not even by choosing it: the choice is overruled while tracking is off.
    expect(read("diary-servings.csv", { mapping: { alcoholG: "Alcohol (g)" } }).columns.find((column) => column.header === "Alcohol (g)")!.field).toBeNull();

    const tracking = { ...SETUP, alcoholTracking: true };
    const on = read("diary-servings.csv", NO_CHOICES, tracking);
    expect(on.columns.find((column) => column.header === "Alcohol (g)")!.field).toBe("alcoholG");
    expect(alcoholLeftOut(on, tracking)).toBeNull();
    expect(on.meals[2]!.items[1]).toMatchObject({ name: "Red wine", alcoholG: 15.6 });
    const shown = draw({ preview: on, setup: tracking });
    expect(shown).toContain('value="alcoholG"');
    expect(text(shown)).toContain("Alcohol at least 16 g");
  });

  it("lists the lines that cannot be imported with their line number and reason", () => {
    const preview = read("diary-servings.csv");
    expect(preview.problems.map((problem) => problem.line)).toEqual([7, 8]);
    const shown = text(draw({ preview }));
    expect(shown).toContain("Lines that cannot be imported (2)");
    expect(shown).toMatch(/Line 7 "minus" in column "Energy \(kcal\)" is not a number\./);
    expect(shown).toContain("Line 8 The line has no date.");
    // The reader's notes are shown, except those that tell an assistant which argument to set.
    expect(shown).toContain("A salt column is not imported");
    expect(userNotes(read("diary-ambiguous.csv")).join(" ")).not.toMatch(/dateOrder|energyUnit|mapping/);
  });

  it("asks for the date order when the file does not settle it, and shows nothing read under a guess", () => {
    const preview = read("diary-ambiguous.csv");
    expect(needsDateOrder(preview)).toBe(true);
    const markup = draw({ preview });
    const shown = text(markup);
    expect(shown).toContain("The dates in this file can be read day first or month first");
    expect(shown).toContain("One of the dates in the file is Fri, 3 Apr 2026 when read day first, and Wed, 4 Mar 2026 when read month first.");
    // No order is marked as chosen, nothing read under the guess is shown, and the check waits.
    expect(markup).not.toMatch(/aria-pressed="true"[^>]*>(Year|Day|Month) first/);
    expect(shown).not.toContain("The first meals, to check");
    expect(shown).not.toContain("What the file holds");
    expect(markup).toMatch(/<button type="button" class="primary" disabled="">Check against Supabody/);

    const chosen = read("diary-ambiguous.csv", { mapping: {}, dateOrder: "dmy" });
    expect(needsDateOrder(chosen)).toBe(false);
    const after = draw({ preview: chosen, choices: { mapping: {}, dateOrder: "dmy" } });
    expect(after).toMatch(/aria-pressed="true"[^>]*>Day first/);
    expect(text(after)).toContain("First date in the file: 03/04/2026 · Day first: Fri, 3 Apr 2026");
    expect(text(after)).toContain("Fri, 3 Apr 2026 · no time · Breakfast");
    expect(after).toMatch(/<button type="button" class="primary">Check against Supabody/);
    expect(read("diary-ambiguous.csv", { mapping: {}, dateOrder: "mdy" }).meals[0]!.date).toBe("2026-03-04");
  });

  it("corrects what a column is read as, one column holding one thing", () => {
    const preview = read("diary-ambiguous.csv");
    const meal = preview.columns.find((column) => column.header === "Meal")!;
    expect(meal.field).toBe("mealType");
    // The meal column read as the food name instead.
    const renamed = withColumn(NO_CHOICES, preview, meal.index, "name");
    expect(renamed.mapping).toEqual({ mealType: null, name: meal.index });
    const again = read("diary-ambiguous.csv", renamed);
    expect(again.columns[meal.index]!.field).toBe("name");
    // Left out altogether, and with it the only name: nothing can be imported, and the view says which column is missing.
    const dropped = read("diary-ambiguous.csv", withColumn(renamed, again, meal.index, null));
    expect(dropped.columns[meal.index]!.field).toBeNull();
    expect(notUsableReason(dropped)).toBe("name");
    // A field moved to another column leaves its old column unread.
    const moved = read("diary-ambiguous.csv", withColumn(NO_CHOICES, preview, 3, "energyKcal"));
    expect(moved.columns.map((column) => column.field)).toEqual(["date", "mealType", null, "energyKcal", "carbsG", "proteinG"]);
    const markup = draw({ preview: { ...dropped, settings: { ...dropped.settings, dateOrderCertain: true } } });
    expect(text(markup)).toContain("No column is read as the food name or the meal.");
    expect(markup).toMatch(/class="primary" disabled="">Check against Supabody/);
  });
});

describe("the parts a file is sent in", () => {
  const meal = (date: string, line: number, name = "Soup"): ImportMeal => ({ line, date, items: [{ line, name, energyKcal: 300 }] });

  it("keeps a date in one part and sends long meals in smaller parts", () => {
    const meals = Array.from({ length: 250 }, (_, index) => meal(`2026-01-${String(1 + Math.floor(index / 10)).padStart(2, "0")}`, index + 2));
    const { chunks, splitDates } = planParts(meals);
    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 50]);
    expect(splitDates).toEqual([]);
    expect(chunks.every((chunk) => chunk.length <= IMPORT_MEALS_PER_CALL)).toBe(true);
    const long = Array.from({ length: 90 }, (_, index) => ({ ...meal(`2026-02-${String(1 + (index % 28)).padStart(2, "0")}`, index + 2), items: Array.from({ length: 30 }, () => ({ name: "x".repeat(150), energyKcal: 1, proteinG: 1, carbsG: 1, fatG: 1 })) }));
    const parts = planParts(long).chunks;
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flat()).toHaveLength(90);
    expect(Math.max(...parts.map((chunk) => JSON.stringify(chunk).length))).toBeLessThan(600_000);
    expect(planParts([])).toEqual({ chunks: [], splitDates: [] });
  });
});

describe("the check against Supabody", () => {
  it("adds up what each part's answer says, and shows new against already there before anything is saved", () => {
    const check = addCheck(addCheck(EMPTY_CHECK, recorded("meal-import-check").structuredContent), recorded("meal-import-check-again").structuredContent);
    expect(check).toMatchObject({ fresh: 3, already: 3, deletedEarlier: 0, problemCount: 2 });
    const markup = draw({ preview: read("diary-ambiguous.csv", { mapping: {}, dateOrder: "dmy" }), run: { ...RUN, check } });
    const shown = text(markup);
    expect(shown).toMatch(/New meals 3 Already in Supabody 3 Cannot be imported 2/);
    expect(shown).toContain('Line 5 date "2026-02-30" is not a calendar date.');
    expect(shown).toContain("Nothing is saved yet.");
    expect(buttons(markup)).toEqual(["Import 3 meals", "Change how the file is read"]);
  });

  it("offers no import when nothing is new", () => {
    const check = addCheck(EMPTY_CHECK, recorded("meal-import-check-again").structuredContent);
    const markup = draw({ preview: read("diary-ambiguous.csv"), run: { ...RUN, check } });
    expect(text(markup)).toContain("Nothing new would be imported.");
    expect(buttons(markup)).toEqual(["Change how the file is read"]);
  });

  it("shows progress while checking, and a way back when the check got no answer", () => {
    const checking = draw({ preview: read("diary-ambiguous.csv"), run: { ...RUN, phase: "checking", parts: 4, partsDone: 1 } });
    expect(text(checking)).toContain("Checking part 2 of 4…");
    expect(checking).toMatch(/<progress[^>]*max="4"[^>]*value="1"/);
    expect(buttons(checking)).toEqual(["Cancel"]);
    const lost = draw({ preview: read("diary-ambiguous.csv"), run: { ...RUN, phase: "check_interrupted", message: "tools/call: no answer from the host" } });
    expect(text(lost)).toContain("Nothing was saved.");
    expect(buttons(lost)).toEqual(["Check again", "Change how the file is read"]);
  });
});

describe("importing", () => {
  const answer = recorded("meal-import-result").structuredContent;
  const result = addImport(EMPTY_IMPORT, answer);

  it("adds up the parts, carries the import's id over, and keeps the rows that were not imported", () => {
    expect(result).toMatchObject({ imported: 3, already: 0, notSaved: 1, from: "2026-03-02", to: "2026-03-03", importId: answer.importId, changeIds: [answer.changeId] });
    expect(result.rows).toEqual([{ line: 5, status: "failed", text: 'date "2026-02-30" is not a calendar date. Use YYYY-MM-DD.' }]);
    const later = addImport(result, { ...answer, importId: "another", imported: 2, failed: 0, rows: [], from: "2026-02-01", to: "2026-02-02" });
    expect(later).toMatchObject({ imported: 5, notSaved: 1, from: "2026-02-01", to: "2026-03-03", importId: answer.importId, changeIds: [answer.changeId] });
    // An answer that is not what the tool returns counts for nothing.
    expect(addImport(result, "nonsense")).toEqual(result);
    expect(addImport(result, { imported: -4, changeId: "7", rows: [{ line: "x" }] })).toEqual(result);
  });

  it("shows progress per part and lets the user stop between parts", () => {
    const markup = draw({ run: { ...RUN, phase: "importing", parts: 3, partsDone: 1, wrote: true, result } });
    expect(text(markup)).toContain("Part 1 of 3 saved");
    expect(markup).toMatch(/<progress[^>]*max="3"[^>]*value="1"/);
    expect(text(markup)).toMatch(/Imported 3 Already in Supabody 0 Not saved 1/);
    expect(buttons(markup)).toEqual(["Stop after this part"]);
    const stopping = draw({ run: { ...RUN, phase: "importing", parts: 3, partsDone: 1, wrote: true, stopAsked: true, result } });
    expect(stopping).toMatch(/<button[^>]*disabled=""[^>]*>Stopping after this part…/);
    // The last part cannot be stopped: there is nothing after it.
    expect(draw({ run: { ...RUN, phase: "importing", parts: 3, partsDone: 2, wrote: true, result } })).toMatch(/<button[^>]*disabled=""[^>]*>Stop after this part/);
  });

  it("ends with the counts, the rows that were not imported, the change number and how to undo", () => {
    const run: Run = { ...RUN, phase: "done", parts: 1, partsDone: 1, wrote: true, result };
    const note = modelNote(run, "MyFitnessPal");
    const markup = draw({ run: { ...run, note: { text: note, sent: true } } });
    const shown = text(markup);
    expect(shown).toContain("Import finished");
    expect(shown).toMatch(/Imported 3 Already in Supabody 0 Not saved 1 Days covered 2 Mar – 3 Mar 2026 Change number \d+/);
    expect(shown).toContain('Line 5 not saved: date "2026-02-30" is not a calendar date.');
    expect(shown).toContain(`To take this import back, ask your assistant to undo change ${answer.changeId}. That removes every meal this import saved.`);
    expect(shown).toContain("Your assistant was told:");
    expect(buttons(markup)).toEqual(["Import another file"]);

    expect(note).toContain("(file from MyFitnessPal) finished.");
    expect(note).toContain("3 meals were imported, dated 2026-03-02 to 2026-03-03; 0 were already in Supabody; 1 could not be saved (file lines 5).");
    expect(note).toContain(`changeId ${answer.changeId}: undo_change with it removes every meal this import saved.`);
    // The note holds counts and line numbers, and no food.
    expect(note).not.toMatch(/breakfast|lunch|dinner/i);
    // Where the host takes no note, the user is given the words instead.
    expect(text(draw({ run: { ...run, note: { text: note, sent: false } } }))).toContain("This assistant takes no note from this view.");
  });

  it("can be continued after a stop, and sent again after a part got no answer", () => {
    const stopped: Run = { ...RUN, phase: "stopped", parts: 3, partsDone: 1, wrote: true, result };
    expect(text(draw({ run: stopped }))).toContain("1 of 3 parts were sent. What was saved stays saved.");
    expect(buttons(draw({ run: stopped }))).toEqual(["Continue with part 2 of 3"]);
    expect(modelNote(stopped, null)).toContain("was stopped by the user after 1 of 3 parts");
    const lost: Run = { ...RUN, phase: "interrupted", parts: 3, partsDone: 2, wrote: true, result, message: "tools/call: no answer from the host" };
    expect(text(draw({ run: lost }))).toContain("Sending it again is safe; meals that were saved are not saved twice.");
    expect(buttons(draw({ run: lost }))).toEqual(["Send part 3 again"]);
  });

  it("shows the tool's own refusal and offers nothing further", () => {
    const refusal = recorded("meal-import-refused");
    expect(refusal.isError).toBe(true);
    const message = refusal.content![0]!.text;
    const before = draw({ preview: read("diary-ambiguous.csv"), run: { ...RUN, phase: "refused", wrote: true, message } });
    expect(before).toMatch(/role="alert"[^>]*>\s*This connection is read-only\. To change data, the user needs to reconnect Supabody and allow changes\./);
    expect(text(before)).toContain("Nothing was saved.");
    expect(buttons(before)).toEqual([]);
    expect(before).not.toContain("<input");
    expect(before).not.toContain("<select");
    // Refused part-way: what was saved before is still reported, with its change number, and still nothing to press.
    const run: Run = { ...RUN, phase: "refused", parts: 3, partsDone: 1, wrote: true, result, message };
    const after = draw({ run });
    expect(text(after)).toContain("The parts sent before this were saved.");
    expect(text(after)).toContain(`undo change ${answer.changeId}`);
    expect(buttons(after)).toEqual([]);
    expect(modelNote(run, null)).toContain(`ended after 1 of 3 parts, because Supabody answered: "${message}"`);
    expect(modelNote({ ...RUN, phase: "refused", message }, null)).toContain("Nothing was saved, so there is nothing to undo.");
  });
});
