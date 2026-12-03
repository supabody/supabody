import { describe, expect, it } from "vitest";
import { CsvFileError, readHeader } from "./diary-csv.js";
import {
  DIARY_FIELDS, type ImportMeal, IMPORT_MEALS_PER_CALL, checkImportMeal, chunkImportMeals, columnFactor, detectApp, importFingerprint, proposeMapping, readDiaryCsv, readMealType,
} from "./diary-import.js";
import { importMealSchema } from "./diary-import-schema.js";
import { IMPORT_APPS, NUTRIENT_SOURCES, NUTRIENT_SOURCE_LABELS, importSource } from "./nutrition-rules.js";

/**
 * Files written here by hand in each app's column layout, as the apps document and users
 * post them: enough rows to exercise what is particular to each.
 */

// MyFitnessPal "Nutrition Summary": one row per meal per day, no food names.
const MYFITNESSPAL = `Date,Meal,Calories,Fat (g),Saturated Fat,Polyunsaturated Fat,Monounsaturated Fat,Trans Fat,Cholesterol,Sodium (mg),Potassium,Carbohydrates (g),Fiber,Sugar,Protein (g),Vitamin A,Vitamin C,Calcium,Iron,Note
2026-03-02,Breakfast,412,14.2,4.1,2,6.3,0,35,310,420,52.5,6.4,11.8,21.3,12,30,25,15,
2026-03-02,Lunch,655,22,6.5,3.1,9,0.2,70,980,610,71,8,9.5,38,20,45,12,22,"Canteen, guessed"
2026-03-02,Snacks,180,9,1.2,,,0,0,95,,20,2,12,4,,,,,
2026-03-03,Dinner,720.4,30,11,4,12,0.5,95,1250,700,64,7,8,42,35,60,18,30,
`;

// Cronometer "Servings": one row per food, amount and unit in one cell, units in every header.
const CRONOMETER = `Day,Time,Group,Food Name,Amount,Energy (kcal),Alcohol (g),Caffeine (mg),Water (g),B12 (Cobalamin) (µg),Vitamin C (mg),Calcium (mg),Iron (mg),Potassium (mg),Sodium (mg),Carbs (g),Fiber (g),Starch (g),Sugars (g),Added Sugars (g),Net Carbs (g),Fat (g),Cholesterol (mg),Monounsaturated (g),Polyunsaturated (g),Saturated (g),Trans-Fats (g),Protein (g),Category
2026-03-02,7:40 AM,Breakfast,"Oats, rolled, dry",60.00 g,227.40,0.00,0.00,6.50,0.00,0.00,31.20,2.55,217.20,3.60,40.62,6.06,34.50,0.59,0.00,34.56,3.90,0.00,1.19,1.39,0.67,0.00,7.92,Breakfast Cereals
2026-03-02,7:40 AM,Breakfast,"Coffee, brewed",1.00 cup,2.37,0.00,94.80,235.60,0.00,0.00,4.74,0.02,116.13,4.74,0.00,0.00,0.00,0.00,0.00,0.00,0.05,0.00,0.04,0.00,0.00,0.00,0.28,Beverages
2026-03-02,12:55 PM,Lunch,Lentil soup,1.50 cup,279.00,0.00,0.00,300.00,0.00,4.20,57.00,5.10,540.00,1140.00,40.50,12.00,20.10,3.90,,28.50,5.40,0.00,1.80,1.50,0.90,0.00,18.00,Soups
2026-03-02,7:15 PM,Dinner,"Wine, red",150.00 ml,127.50,15.90,0.00,129.00,0.00,0.00,12.00,0.69,190.50,6.00,3.92,0.00,0.00,0.93,0.00,3.92,0.00,0.00,0.00,0.00,0.00,0.00,0.11,Alcohol
`;

// Lose It! export: quantity and units apart, a Deleted column, "n/a" for missing figures.
const LOSEIT = `Date,Name,Icon,Meal,Quantity,Units,Calories,Deleted,Fat (g),Protein (g),Carbohydrates (g),Saturated Fat (g),Sugars (g),Fiber (g),Cholesterol (mg),Sodium (mg)
03/14/2026,Greek Yogurt,Yogurt,Breakfast,1,Cup,146,false,3.8,20,7.9,2.4,7,0,15,68
03/14/2026,Banana,Banana,Breakfast,1,Each,105,false,0.4,1.3,27,0.1,14.4,3.1,0,1
03/14/2026,Donut,Donut,Snacks,1,Each,269,true,15,3.7,31,6,14,0.9,19,257
03/14/2026,Turkey Sandwich,Sandwich,Lunch,1,Each,320,false,n/a,n/a,n/a,n/a,n/a,n/a,n/a,n/a
03/15/2026,Chicken Curry,Chicken,Dinner,1.5,Servings,540,false,21,38,44,7,9,5,95,880
`;

// MacroFactor food log: serving size in one cell.
const MACROFACTOR = `Date,Time,Food Name,Serving Size,Calories (kcal),Protein (g),Fat (g),Carbs (g),Fiber (g)
2026-04-01,08:05,Overnight oats,350 g,410,24,11,55,9
2026-04-01,08:05,Blueberries,80 g,46,0.6,0.3,11.6,1.9
2026-04-01,13:10,Burrito bowl,1 bowl,690,41,24,78,13
`;

// A German spreadsheet: semicolons, decimal commas, dates with dots, energy in kilojoules.
const GERMAN = `Datum;Uhrzeit;Mahlzeit;Lebensmittel;Menge;Brennwert (kJ);Eiweiß (g);Kohlenhydrate (g);Fett (g);Natrium (g);Salz (g)
13.03.2026;07:30;Frühstück;Müsli mit Milch;1 Portion;1464,4;12,5;48,0;9,2;0,12;0,3
13.03.2026;12:45;Mittagessen;Linseneintopf;1 Teller;1673,6;21,0;52,4;7,5;0,84;2,1
14.03.2026;19:10;Abendessen;Brot mit Käse;2 Scheiben;2092;24,3;44,0;26,1;0,9;2,3
`;

const meal = (overrides: Partial<ImportMeal> = {}): ImportMeal => ({ line: 2, date: "2026-03-02", items: [{ name: "Porridge", energyKcal: 300 }], ...overrides });

describe("recognising the app", () => {
  it("tells the surveyed apps apart by their columns", () => {
    const headers = (csv: string) => csv.split("\n")[0]!.split(",");
    expect(detectApp(headers(MYFITNESSPAL))).toBe("myfitnesspal");
    expect(detectApp(headers(CRONOMETER))).toBe("cronometer");
    expect(detectApp(headers(LOSEIT))).toBe("loseit");
    expect(detectApp(headers(MACROFACTOR))).toBe("macrofactor");
    expect(detectApp(["meal_id", "date", "item_name", "totals_only"])).toBe("supabody");
    expect(detectApp(["Datum", "Lebensmittel", "Brennwert"])).toBeNull();
  });

  it("has a nutrient source and a label for every app", () => {
    for (const app of IMPORT_APPS) {
      expect(NUTRIENT_SOURCES).toContain(importSource(app));
      expect(NUTRIENT_SOURCE_LABELS[importSource(app)]).toMatch(/^imported from /);
    }
  });
});

describe("mapping columns", () => {
  it("has aliases for every field and maps each column once", () => {
    const mapping = proposeMapping(CRONOMETER.split("\n")[0]!.split(","));
    const used = Object.values(mapping);
    expect(new Set(used).size).toBe(used.length);
    for (const field of Object.keys(mapping)) expect(DIARY_FIELDS).toContain(field);
  });

  it("never takes a part for the whole", () => {
    const headers = ["Date", "Food", "Sugar Alcohols (g)", "Saturated Fat (g)", "Net Carbs (g)", "Salt (g)", "Trans Fat (g)", "Alcohol by volume"];
    const mapping = proposeMapping(headers);
    expect(mapping.sugarG).toBeUndefined();
    expect(mapping.alcoholG).toBeUndefined();
    expect(mapping.fatG).toBeUndefined();
    expect(mapping.carbsG).toBeUndefined();
    expect(mapping.sodiumMg).toBeUndefined();
    expect(mapping.saturatedFatG).toBe(3);
    expect(mapping.transFatG).toBe(6);
  });

  it("prefers the kilocalorie column when a file has both", () => {
    expect(proposeMapping(["Date", "Food", "Energy (kJ)", "Energy (kcal)"]).energyKcal).toBe(3);
  });

  it("finds added sugar under longer names, but not in the sugar column", () => {
    expect(proposeMapping(["Date", "Food", "Sugars (g)", "Added Sugars incl. syrups (g)"])).toMatchObject({ sugarG: 2, addedSugarG: 3 });
  });

  it("converts a column whose header states another mass unit, and leaves out what cannot be converted", () => {
    expect(columnFactor("sodiumMg", readHeader("Sodium (g)"))).toBe(1000);
    expect(columnFactor("sodiumMg", readHeader("Sodium"))).toBe(1);
    expect(columnFactor("proteinG", readHeader("Protein (mg)"))).toBe(0.001);
    expect(columnFactor("selenium", readHeader("Selenium (mg)"))).toBe(1000);
    expect(columnFactor("vitamin_a", readHeader("Vitamin A (IU)"))).toBeNull();
    // Without a unit, a vitamin column is as likely a percentage of a daily value.
    expect(columnFactor("vitamin_c", readHeader("Vitamin C"))).toBeNull();
    expect(columnFactor("potassium", readHeader("Potassium"))).toBe(1);
    expect(proposeMapping(["Date", "Food", "Vitamin A (IU)", "Iron (%)", "Vitamin C"])).toEqual({ date: 0, name: 1 });
  });

  it("reads meal names in several languages and leaves unknown ones alone", () => {
    expect(readMealType("Breakfast")).toBe("breakfast");
    expect(readMealType("Snacks")).toBe("snack");
    expect(readMealType("LUNCHES")).toBe("lunch");
    expect(readMealType("Frühstück")).toBe("breakfast");
    expect(readMealType("Pre-Workout")).toBe("pre_workout");
    expect(readMealType("Second breakfast")).toBe("second_breakfast");
    expect(readMealType("Meal 4")).toBeNull();
    expect(readMealType("constructor")).toBeNull();
    expect(readMealType("n/a")).toBeNull();
    expect(readMealType(undefined)).toBeNull();
  });
});

describe("MyFitnessPal", () => {
  const preview = readDiaryCsv(MYFITNESSPAL);

  it("imports each row as a meal given as totals, named after the meal and the app", () => {
    expect(preview).toMatchObject({ usable: true, app: "myfitnesspal", appName: "MyFitnessPal", problems: [] });
    expect(preview.meals).toHaveLength(4);
    expect(preview.meals[0]).toEqual({
      line: 2, date: "2026-03-02", mealType: "breakfast", totalsOnly: true,
      items: [{
        line: 2, name: "Breakfast (MyFitnessPal)", energyKcal: 412, proteinG: 21.3, carbsG: 52.5, fatG: 14.2, fibreG: 6.4, sugarG: 11.8, saturatedFatG: 4.1, transFatG: 0, sodiumMg: 310,
        otherNutrients: { monounsaturated_fat: 6.3, polyunsaturated_fat: 2, cholesterol: 35, potassium: 420 },
      }],
    });
    expect(preview.meals[1]!.note).toBe("Canteen, guessed");
    expect(preview.meals[2]!.mealType).toBe("snack");
    expect(preview.meals[3]!.items[0]!.energyKcal).toBe(720.4);
  });

  it("keeps empty cells missing and leaves out the percentage columns", () => {
    const snack = preview.meals[2]!.items[0]!;
    expect(snack.otherNutrients).toEqual({ cholesterol: 0 });
    expect("addedSugarG" in snack).toBe(false);
    for (const header of ["Vitamin A", "Vitamin C", "Calcium", "Iron"]) expect(preview.columns.find((column) => column.header === header)!.field).toBeNull();
    expect(preview.notes.join(" ")).toMatch(/"Vitamin A", "Vitamin C", "Calcium", "Iron"/);
    expect(preview.counts).toMatchObject({ meals: 4, items: 0, days: 2, from: "2026-03-02", to: "2026-03-03", withoutTime: 4, withoutEnergy: 0 });
    expect(preview.notes.join(" ")).toMatch(/4 of 4 meals have no time of day/);
  });
});

describe("Cronometer", () => {
  const preview = readDiaryCsv(CRONOMETER);

  it("groups food lines into meals by day and group, with the earliest time", () => {
    expect(preview).toMatchObject({ usable: true, app: "cronometer", problems: [] });
    expect(preview.meals.map((entry) => [entry.date, entry.time, entry.mealType, entry.items.length])).toEqual([
      ["2026-03-02", "07:40", "breakfast", 2],
      ["2026-03-02", "12:55", "lunch", 1],
      ["2026-03-02", "19:15", "dinner", 1],
    ]);
    expect(preview.counts).toMatchObject({ meals: 3, items: 4, withoutTime: 0 });
  });

  it("splits the amount cell and reads every nutrient in its unit", () => {
    expect(preview.meals[0]!.items[0]).toEqual({
      line: 2, name: "Oats, rolled, dry", quantity: 60, unit: "g", energyKcal: 227.4, proteinG: 7.92, carbsG: 40.62, fatG: 3.9, fibreG: 6.06, sugarG: 0.59, addedSugarG: 0, saturatedFatG: 0.67,
      transFatG: 0, sodiumMg: 3.6, caffeineMg: 0, alcoholG: 0,
      otherNutrients: { monounsaturated_fat: 1.19, polyunsaturated_fat: 1.39, cholesterol: 0, starch: 34.5, potassium: 217.2, calcium: 31.2, iron: 2.55, vitamin_c: 0, vitamin_b12: 0 },
    });
    expect(preview.meals[0]!.items[1]).toMatchObject({ name: "Coffee, brewed", quantity: 1, unit: "cup", caffeineMg: 94.8 });
    expect(preview.meals[2]!.items[0]).toMatchObject({ name: "Wine, red", alcoholG: 15.9 });
  });

  it("leaves a blank added-sugar cell missing and does not import net carbs", () => {
    const soup = preview.meals[1]!.items[0]!;
    expect(soup.sugarG).toBe(3.9);
    expect("addedSugarG" in soup).toBe(false);
    expect(preview.mapping.carbsG).toBe(15);
    expect(preview.notes.join(" ")).toMatch(/net carbs column is not imported/);
    expect(preview.notes.join(" ")).toMatch(/"Water \(g\)", "Category"/);
  });

  it("can import every line as its own meal", () => {
    const lines = readDiaryCsv(CRONOMETER, { grouping: "lines" });
    expect(lines.meals).toHaveLength(4);
    expect(lines.meals[0]).toMatchObject({ time: "07:40", mealType: "breakfast", items: [{ name: "Oats, rolled, dry" }] });
    expect(lines.settings.grouping).toBe("lines");
  });
});

describe("Lose It!", () => {
  const preview = readDiaryCsv(LOSEIT);

  it("reads month-first dates, skips deleted entries and keeps n/a missing", () => {
    expect(preview).toMatchObject({ usable: true, app: "loseit", problems: [], skipped: { deleted: 1 } });
    expect(preview.settings).toMatchObject({ dateOrder: "mdy", dateOrderCertain: true });
    expect(preview.meals.map((entry) => [entry.date, entry.mealType, entry.items.map((item) => item.name)])).toEqual([
      ["2026-03-14", "breakfast", ["Greek Yogurt", "Banana"]],
      ["2026-03-14", "lunch", ["Turkey Sandwich"]],
      ["2026-03-15", "dinner", ["Chicken Curry"]],
    ]);
    expect(preview.meals[1]!.items[0]).toEqual({ line: 5, name: "Turkey Sandwich", quantity: 1, unit: "Each", energyKcal: 320 });
    expect(preview.meals[2]!.items[0]).toMatchObject({ quantity: 1.5, unit: "Servings", sodiumMg: 880, otherNutrients: { cholesterol: 95 } });
    expect(preview.notes.join(" ")).toMatch(/1 entry is marked as deleted/);
    expect(preview.columns.find((column) => column.header === "Icon")!.field).toBeNull();
  });
});

describe("MacroFactor", () => {
  it("groups lines without a meal column by their time", () => {
    const preview = readDiaryCsv(MACROFACTOR);
    expect(preview).toMatchObject({ usable: true, app: "macrofactor", problems: [] });
    expect(preview.meals).toHaveLength(2);
    expect(preview.meals[0]).toMatchObject({ date: "2026-04-01", time: "08:05", items: [{ name: "Overnight oats", quantity: 350, unit: "g" }, { name: "Blueberries", quantity: 80, unit: "g" }] });
    expect(preview.meals[0]!.mealType).toBeUndefined();
    expect(preview.meals[1]!.items[0]).toMatchObject({ name: "Burrito bowl", quantity: 1, unit: "bowl", fibreG: 13 });
  });
});

describe("a file from an unknown app", () => {
  it("reads semicolons, decimal commas, dotted dates, kilojoules and sodium in grams", () => {
    const preview = readDiaryCsv(GERMAN);
    expect(preview).toMatchObject({ usable: true, app: null, appName: null, problems: [], file: { delimiter: ";", decimalComma: true } });
    expect(preview.settings).toMatchObject({ dateOrder: "dmy", dateOrderCertain: true, energyUnit: "kJ", energyUnitFrom: "header" });
    expect(preview.meals[0]).toEqual({
      line: 2, date: "2026-03-13", time: "07:30", mealType: "breakfast",
      items: [{ line: 2, name: "Müsli mit Milch", quantity: 1, unit: "Portion", energyKcal: 350, proteinG: 12.5, carbsG: 48, fatG: 9.2, sodiumMg: 120 }],
    });
    expect(preview.meals[2]!.items[0]).toMatchObject({ energyKcal: 500, sodiumMg: 900 });
    expect(preview.notes.join(" ")).toMatch(/salt column is not imported/);
  });

  it("reads the same file from UTF-16 bytes", () => {
    const bytes = new Uint8Array(2 + GERMAN.length * 2);
    bytes.set([0xff, 0xfe]);
    for (let i = 0; i < GERMAN.length; i++) bytes.set([GERMAN.charCodeAt(i) & 0xff, GERMAN.charCodeAt(i) >> 8], 2 + i * 2);
    const preview = readDiaryCsv(bytes);
    expect(preview.file.encoding).toBe("utf-16le");
    expect(preview.meals[0]!.items[0]!.name).toBe("Müsli mit Milch");
  });

  it("lets the caller name the app, the mapping, the date order and the energy unit", () => {
    const csv = "When,What,Energy,P\n05/06/2026,Stew,1500,30\n07/06/2026,Rice,900,5\n";
    const guessed = readDiaryCsv(csv);
    expect(guessed.usable).toBe(false);
    expect(guessed.notes[0]).toMatch(/No column with the date was found.*"When", "What", "Energy", "P"/);

    const mapped = readDiaryCsv(csv, { app: "fatsecret", mapping: { date: "when", name: 1, proteinG: "P" } });
    expect(mapped.settings).toMatchObject({ dateOrder: "dmy", dateOrderCertain: false, energyUnit: "kcal", energyUnitFrom: mapped.settings.energyUnitFrom });
    expect(mapped.notes.join(" ")).toMatch(/read day\/month\/year\. Confirm this with the user/);
    expect(mapped.meals.map((entry) => entry.date)).toEqual(["2026-06-05", "2026-06-07"]);
    expect(mapped.meals[0]!.items[0]).toMatchObject({ name: "Stew", energyKcal: 1500, proteinG: 30 });

    const chosen = readDiaryCsv(csv, { mapping: { date: 0, name: 1, proteinG: 3 }, dateOrder: "mdy", energyUnit: "kJ" });
    expect(chosen.settings).toMatchObject({ dateOrder: "mdy", dateOrderCertain: true, energyUnit: "kJ", energyUnitFrom: "chosen" });
    expect(chosen.meals.map((entry) => entry.date)).toEqual(["2026-05-06", "2026-07-06"]);
    expect(chosen.meals[0]!.items[0]!.energyKcal).toBe(358.5);
    expect(chosen.notes.join(" ")).not.toMatch(/Confirm this/);
  });

  it("guesses kilojoules from the values and says so", () => {
    const preview = readDiaryCsv("Date,Food,Energy\n2026-03-01,Stew,2900\n2026-03-01,Rice,3100\n2026-03-02,Soup,2700\n");
    expect(preview.settings).toMatchObject({ energyUnit: "kJ", energyUnitFrom: "values" });
    expect(preview.notes.join(" ")).toMatch(/does not state its unit; from its values it was read as kJ/);
  });

  it("moves a column to another field, unmaps one, and ignores a mapping it cannot follow", () => {
    const csv = "Date,Food,Sugar,Fibre\n2026-03-01,Jam,12,1\n";
    const preview = readDiaryCsv(csv, { mapping: { addedSugarG: "Sugar", fibreG: null, nonsense: 1, proteinG: 9, fatG: "Lard" } });
    expect(preview.mapping).toEqual({ date: 0, name: 1, addedSugarG: 2 });
    expect(preview.meals[0]!.items[0]).toEqual({ line: 2, name: "Jam", addedSugarG: 12 });
    expect(preview.notes.filter((note) => /ignored/.test(note))).toHaveLength(3);
    expect(preview.notes.join(" ")).toMatch(/No energy column was found/);
  });

  it("says what is missing when a file cannot be imported", () => {
    expect(readDiaryCsv("").notes).toEqual(["The file is empty."]);
    expect(readDiaryCsv("Date,Calories\n2026-03-01,300\n").notes[0]).toMatch(/No column with a food name or a meal/);
    expect(readDiaryCsv("Date,Food\n2026-03-01,Egg\n").notes[0]).toMatch(/No column with nutrient figures/);
    expect(readDiaryCsv("Date,Food,Calories\n").notes.at(-1)).toBe("The file has no entries to import.");
    expect(() => readDiaryCsv(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toThrow(CsvFileError);
  });
});

describe("lines with problems", () => {
  const csv = `Date,Time,Meal,Food Name,Calories,Protein (g),Sugar (g),Added Sugar (g)
28/09/2026,7:40 AM,Breakfast,Porridge,310,10,5,1
,8:00 AM,Breakfast,Toast,120,4,2,0
31/09/2026,7:15 PM,Dinner,Pasta bake,640,28,9,2
29/09/2026,25:99,Lunch,Soup,210,9,4,0
29/09/2026,1:00 PM,Lunch,Bread,-80,3,1,0
29/09/2026,1:00 PM,Lunch,Cake,350,4,10,30
29/09/2026,1:00 PM,Lunch,Juice,lots,0,20,0
30/09/2026,,,,150,2,,
30/09/2026,6:30 PM,Dinner,Feast,99999,50,,

Totals,,,,2000,100,,
`;
  const preview = readDiaryCsv(csv, { lineOffset: 100 });

  it("reports each bad line with its line number and a reason, and imports the rest", () => {
    expect(preview.problems).toEqual([
      { line: 103, code: "no_date", message: "The line has no date." },
      { line: 104, code: "bad_date", message: '"31/09/2026" is not a date that exists when read day/month/year.' },
      { line: 106, code: "bad_value", message: expect.stringMatching(/^-80 in column "Calories" is negative for energyKcal/) },
      { line: 107, code: "bad_value", message: "Added sugar (30 g) is above sugar (10 g). The two columns may be swapped." },
      { line: 108, code: "bad_value", message: '"lots" in column "Calories" is not a number.' },
      { line: 109, code: "no_name", message: "The line names neither a food nor a meal." },
      { line: 110, code: "bad_value", message: expect.stringMatching(/^99999 in column "Calories" is far too large/) },
    ]);
    expect(preview.meals.map((entry) => [entry.line, entry.date, entry.time, entry.items.map((item) => item.name)])).toEqual([
      [102, "2026-09-28", "07:40", ["Porridge"]],
      [105, "2026-09-29", undefined, ["Soup"]],
    ]);
    expect(preview.skipped).toEqual({ blank: 0, totals: 1, deleted: 0 });
  });

  it("keeps a line whose time cannot be read, without the time", () => {
    expect(preview.notes.join(" ")).toMatch(/1 time could not be read; that line keeps its date/);
    expect(preview.notes.join(" ")).toMatch(/1 line with sums was left out/);
  });
});

describe("meals from lines", () => {
  it("keeps a meal's own wording as its title when it is not a known type", () => {
    const preview = readDiaryCsv("Date,Meal,Food,Calories\n2026-03-01,Meal 4,Shake,200\n2026-03-01,Meal 4,Bar,180\n");
    expect(preview.meals).toEqual([{ line: 2, date: "2026-03-01", name: "Meal 4", items: [{ line: 2, name: "Shake", energyKcal: 200 }, { line: 3, name: "Bar", energyKcal: 180 }] }]);
  });

  it("makes every line a meal when nothing says which lines belong together", () => {
    const preview = readDiaryCsv("Date,Food,Calories\n2026-03-01,Shake,200\n2026-03-01,Shake,200\n2026-03-01,Bar,180\n");
    expect(preview.meals).toHaveLength(3);
    expect(preview.repeatsInFile).toBe(1);
    expect(preview.notes.join(" ")).toMatch(/1 meal is an exact copy of an earlier one/);
  });

  it("splits a meal with more items than a meal can hold", () => {
    const lines = Array.from({ length: 65 }, (_, index) => `2026-03-01,Buffet,Dish ${index + 1},10`);
    const preview = readDiaryCsv(`Date,Meal,Food,Calories\n${lines.join("\n")}\n`);
    expect(preview.meals.map((entry) => [entry.name, entry.items.length, entry.line])).toEqual([["Buffet", 30, 2], ["Buffet (part 2)", 30, 32], ["Buffet (part 3)", 5, 62]]);
  });

  it("shortens over-long names and notes, removes control characters, and says so", () => {
    const preview = readDiaryCsv(`Date,Food,Calories,Note\n2026-03-01,${"x".repeat(200)},100,${"n".repeat(600)}\n2026-03-01,Egg\u0007 boiled,70,\n`);
    expect(preview.meals[0]!.items[0]!.name).toHaveLength(160);
    expect(preview.meals[0]!.note).toHaveLength(500);
    expect(preview.meals[1]!.items[0]!.name).toBe("Egg boiled");
    expect(preview.notes.join(" ")).toMatch(/1 food name is longer than 160 characters/);
    for (const entry of preview.meals) expect(checkImportMeal(entry, "2026-03-02")).toBeNull();
  });

  it("carries an offset written with the time, and counts lines without energy", () => {
    const preview = readDiaryCsv("Timestamp,Food,Calories,Protein\n2026-03-01T08:30:00+01:00,Egg,70,6\n2026-03-01T13:00:00+01:00,Tea,,0\n");
    expect(preview.meals[0]).toMatchObject({ date: "2026-03-01", time: "08:30:00", utcOffsetMinutes: 60 });
    expect(preview.counts.withoutEnergy).toBe(1);
    expect("energyKcal" in preview.meals[1]!.items[0]!).toBe(false);
    expect(preview.notes.join(" ")).toMatch(/1 meal has lines without an energy figure; they are imported with it missing, not as zero/);
  });

  it("reads Supabody's own diary export back, with ids, zones and sources", () => {
    const csv = `meal_id,date,time,utc_offset_seconds,time_zone,meal_type,meal_name,note,totals_only,item_name,quantity,unit,energy_kcal,protein_g,fibre_g,selenium_ug,energy_kcal_source,protein_g_source,fibre_g_source
0b0e7c0e-3f6e-4c57-9d0b-1f2f3a4b5c6d,2026-03-01,08:30:00,3600,Europe/Berlin,breakfast,,,false,Oats,60,g,227,8,6,14,usda,usda,
0b0e7c0e-3f6e-4c57-9d0b-1f2f3a4b5c6d,2026-03-01,08:30:00,3600,Europe/Berlin,breakfast,,,false,Milk,200,ml,92,6.8,,,label,label,
1c1e7c0e-3f6e-4c57-9d0b-1f2f3a4b5c6d,2026-03-01,13:00:00,3600,Europe/Berlin,lunch,Canteen lunch,quick,true,Canteen lunch,,,650,30,,,estimate,estimate,
`;
    const preview = readDiaryCsv(csv);
    expect(preview).toMatchObject({ usable: true, app: "supabody", problems: [] });
    expect(preview.meals).toEqual([
      {
        line: 2, date: "2026-03-01", time: "08:30:00", utcOffsetMinutes: 60, timeZone: "Europe/Berlin", mealType: "breakfast", sourceMealId: "0b0e7c0e-3f6e-4c57-9d0b-1f2f3a4b5c6d",
        items: [
          { line: 2, name: "Oats", quantity: 60, unit: "g", energyKcal: 227, proteinG: 8, fibreG: 6, otherNutrients: { selenium: 14 }, sources: { energyKcal: "usda", proteinG: "usda" } },
          { line: 3, name: "Milk", quantity: 200, unit: "ml", energyKcal: 92, proteinG: 6.8, sources: { energyKcal: "label", proteinG: "label" } },
        ],
      },
      {
        line: 4, date: "2026-03-01", time: "13:00:00", utcOffsetMinutes: 60, timeZone: "Europe/Berlin", mealType: "lunch", name: "Canteen lunch", note: "quick", totalsOnly: true,
        sourceMealId: "1c1e7c0e-3f6e-4c57-9d0b-1f2f3a4b5c6d", items: [{ line: 4, name: "Canteen lunch", energyKcal: 650, proteinG: 30, sources: { energyKcal: "estimate", proteinG: "estimate" } }],
      },
    ]);
    for (const entry of preview.meals) expect(checkImportMeal(importMealSchema.parse(entry), "2026-03-02")).toBeNull();
  });

  it("produces meals that pass the check the server applies", () => {
    for (const csv of [MYFITNESSPAL, CRONOMETER, LOSEIT, MACROFACTOR, GERMAN]) {
      for (const entry of readDiaryCsv(csv).meals) expect(checkImportMeal(importMealSchema.parse(entry), "2026-04-02")).toBeNull();
    }
  });
});

describe("checking one meal", () => {
  const today = "2026-03-10";
  it("accepts a meal with only some figures", () => {
    expect(checkImportMeal(meal(), today)).toBeNull();
    expect(checkImportMeal(meal({ items: [{ name: "Tea" }, { name: "Cake", energyKcal: 300, sugarG: 20, fibreG: 1 }] }), today)).toBeNull();
    expect(checkImportMeal(meal({ time: "07:30", timeZone: "Europe/Berlin", utcOffsetMinutes: 60, mealType: "breakfast", name: "Usual", note: "ok" }), today)).toBeNull();
  });

  it("refuses dates that cannot be right", () => {
    expect(checkImportMeal(meal({ date: "2026-02-30" }), today)).toMatch(/not a calendar date/);
    expect(checkImportMeal(meal({ date: "02/03/2026" }), today)).toMatch(/Use YYYY-MM-DD/);
    expect(checkImportMeal(meal({ date: "2026-03-12" }), today)).toBeNull();
    expect(checkImportMeal(meal({ date: "2026-03-13" }), today)).toMatch(/in the future \(today is 2026-03-10\)/);
    expect(checkImportMeal(meal({ date: "2006-03-11" }), today)).toBeNull();
    expect(checkImportMeal(meal({ date: "2005-12-31" }), today)).toMatch(/more than 20 years back/);
  });

  it("refuses bad times, zones, types and texts with what to do instead", () => {
    expect(checkImportMeal(meal({ time: "7:30" }), today)).toMatch(/Use 24-hour HH:MM/);
    expect(checkImportMeal(meal({ time: "24:00" }), today)).toMatch(/not a time of day/);
    expect(checkImportMeal(meal({ timeZone: "Mars/Olympus" }), today)).toMatch(/not a known time zone/);
    expect(checkImportMeal(meal({ utcOffsetMinutes: 2000 }), today)).toMatch(/not a real UTC offset/);
    expect(checkImportMeal(meal({ mealType: "brunch" }), today)).toMatch(/is not one of breakfast/);
    expect(checkImportMeal(meal({ name: "x".repeat(121) }), today)).toMatch(/1 to 120 characters/);
    expect(checkImportMeal(meal({ note: "x".repeat(501) }), today)).toMatch(/longer than 500/);
    expect(checkImportMeal(meal({ sourceMealId: "17" }), today)).toMatch(/not an id from a Supabody export/);
  });

  it("refuses bad items and figures", () => {
    expect(checkImportMeal(meal({ items: [] }), today)).toMatch(/has no items/);
    expect(checkImportMeal(meal({ items: Array.from({ length: 31 }, () => ({ name: "x" })) }), today)).toMatch(/at most 30/);
    expect(checkImportMeal(meal({ totalsOnly: true, items: [{ name: "a" }, { name: "b" }] }), today)).toMatch(/exactly one item/);
    expect(checkImportMeal(meal({ items: [{ name: "  " }] }), today)).toMatch(/needs a name/);
    expect(checkImportMeal(meal({ items: [{ name: "Egg", quantity: 0 }] }), today)).toMatch(/quantity 0/);
    expect(checkImportMeal(meal({ items: [{ name: "Egg", unit: "x".repeat(25) }] }), today)).toMatch(/unit longer than 24/);
    expect(checkImportMeal(meal({ items: [{ name: "Egg", proteinG: -1 }] }), today)).toMatch(/"Egg" has proteinG -1; it must be between 0 and 5000 g/);
    expect(checkImportMeal(meal({ items: [{ name: "Egg", sodiumMg: 20_001 }] }), today)).toMatch(/between 0 and 20000 mg/);
    expect(checkImportMeal(meal({ items: [{ name: "Egg", energyKcal: Number.NaN }] }), today)).toMatch(/energyKcal NaN/);
    expect(checkImportMeal(meal({ items: [{ name: "Jam", sugarG: 5, addedSugarG: 6 }] }), today)).toMatch(/addedSugarG 6 above sugarG 5/);
    expect(checkImportMeal(meal({ items: [{ name: "Jam", sugarG: 5, addedSugarG: 5.04 }] }), today)).toBeNull();
    expect(checkImportMeal(meal({ items: [{ name: "Egg", otherNutrients: { unobtainium: 1 } }] }), today)).toMatch(/unknown nutrient code "unobtainium"/);
    expect(checkImportMeal(meal({ items: [{ name: "Egg", otherNutrients: { iron: -1 } }] }), today)).toMatch(/iron -1/);
    expect(checkImportMeal(meal({ items: [{ name: "a", energyKcal: 15_000 }, { name: "b", energyKcal: 15_000 }] }), today)).toMatch(/comes to energyKcal 30000/);
  });
});

describe("telling meals apart and sending them", () => {
  it("fingerprints what identifies a meal and nothing that depends on a time zone or on mapping more columns", () => {
    const base = meal({ time: "07:30", mealType: "breakfast" });
    expect(importFingerprint(base)).toBe(importFingerprint({ ...base, line: 99, timeZone: "Asia/Tokyo", note: "x", items: [{ name: " porridge ", energyKcal: 300.04, proteinG: 12, sodiumMg: 5, line: 4 }] }));
    for (const other of [{ date: "2026-03-03" }, { time: "07:31" }, { mealType: "lunch" }, { name: "Usual" }, { utcOffsetMinutes: 60 }, { totalsOnly: true }, { items: [{ name: "Porridge", energyKcal: 301 }] }, { items: [{ name: "Porridge", energyKcal: 300, quantity: 2 }] }]) {
      expect(importFingerprint({ ...base, ...other })).not.toBe(importFingerprint(base));
    }
    // An offset without a time means nothing.
    expect(importFingerprint(meal({ utcOffsetMinutes: 60 }))).toBe(importFingerprint(meal()));
  });

  it("chunks meals in order, keeping a date together where it fits", () => {
    const day = (date: string, count: number) => Array.from({ length: count }, (_, index) => meal({ date, line: index }));
    const { chunks, splitDates } = chunkImportMeals([...day("2026-03-01", 3), ...day("2026-03-02", 3), ...day("2026-03-03", 2)], 4);
    expect(chunks.map((chunk) => chunk.map((entry) => entry.date.slice(-2)).join(""))).toEqual(["010101", "020202", "0303"]);
    expect(splitDates).toEqual([]);
    const long = chunkImportMeals([...day("2026-03-01", 2), ...day("2026-03-02", 9), ...day("2026-03-03", 1)], 4);
    expect(long.chunks.map((chunk) => chunk.length)).toEqual([2, 4, 4, 1, 1]);
    expect(long.splitDates).toEqual(["2026-03-02"]);
    expect(chunkImportMeals([]).chunks).toEqual([]);
    expect(chunkImportMeals(day("2026-03-01", IMPORT_MEALS_PER_CALL)).chunks).toHaveLength(1);
  });
});
