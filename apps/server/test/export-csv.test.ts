/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies and tool results are checked field by field */
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { inflateRawSync } from "node:zlib";
import { parseCsv, readDiaryCsv } from "@supabody/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { snake } from "../src/api/export-csv-files.js";
import { PART_BYTES, PART_ROWS, type Section, csvCell, csvPadder, exportCsvStream, jsonSections, padCsvLines } from "../src/api/export-csv.js";
import { localDateInZone } from "../src/ingest/time.js";
import { ZipWriter } from "../src/zip-stream.js";
import { buildFit } from "./fixtures.js";
import { startTestApp } from "./harness.js";

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

/** Reads a zip the plain way, from its directory at the end, checking sizes and checksums against the data. */
function unzip(archive: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThanOrEqual(0);
  let count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  if (at === 0xffffffff || count === 0xffff) {
    const locator = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
    const record = Number(archive.readBigUInt64LE(locator + 8));
    expect(archive.readUInt32LE(record)).toBe(0x06064b50);
    count = Number(archive.readBigUInt64LE(record + 32));
    at = Number(archive.readBigUInt64LE(record + 48));
  }
  for (let entry = 0; entry < count; entry++) {
    expect(archive.readUInt32LE(at)).toBe(0x02014b50);
    const packed = archive.readUInt32LE(at + 20);
    const size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28);
    const extraLength = archive.readUInt16LE(at + 30);
    let local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString();
    if (local === 0xffffffff) local = Number(archive.readBigUInt64LE(at + 46 + nameLength + 4));
    expect(archive.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = inflateRawSync(archive.subarray(start, start + packed));
    expect(data.length).toBe(size);
    files.set(name, data);
    at += 46 + nameLength + extraLength + archive.readUInt16LE(at + 32);
  }
  return files;
}

async function collect(parts: AsyncIterable<Buffer> | Iterable<Buffer>): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for await (const part of parts) out.push(part);
  return out;
}

async function sections(text: string, chunk: number): Promise<Section[]> {
  const bytes = Buffer.from(text);
  async function* source() {
    for (let at = 0; at < bytes.length; at += chunk) yield bytes.subarray(at, at + chunk);
  }
  const out: Section[] = [];
  for await (const section of jsonSections(source())) out.push(section);
  return out;
}

describe("reading the JSON export in sections", () => {
  const value = {
    exportedAt: "2026-12-02T10:00:00.000Z", account: { id: "u1", "odd,key": "a \"quoted\" } ] value", nested: { list: [1, [2, 3], { x: null }] } }, empty: [], nothing: null, count: 3, flag: false,
    meals: [{ id: "m1", name: "Bräd, \\ [tricky] {name}", items: [{ a: 1 }, { a: 2 }] }, { id: "m2", items: [] }], numbers: [1, -2.5, 3e2], words: ["a", "b]"], note: "last, with ü and 🍞",
  };
  const expected: Section[] = [
    { key: "exportedAt", value: value.exportedAt }, { key: "account", value: value.account }, { key: "empty", end: true }, { key: "nothing", value: null }, { key: "count", value: 3 }, { key: "flag", value: false },
    { key: "meals", row: value.meals[0]! }, { key: "meals", row: value.meals[1]! }, { key: "meals", end: true },
    { key: "numbers", row: 1 }, { key: "numbers", row: -2.5 }, { key: "numbers", row: 300 }, { key: "numbers", end: true },
    { key: "words", row: "a" }, { key: "words", row: "b]" }, { key: "words", end: true }, { key: "note", value: value.note },
  ];

  it("gives the same entries however the bytes are cut, also inside a character", async () => {
    for (const text of [JSON.stringify(value), JSON.stringify(value, null, 2)]) {
      for (const chunk of [1, 2, 3, 7, 64, 100_000]) expect(await sections(text, chunk)).toEqual(expected);
    }
  });

  it("reads an empty object and a list written in pieces", async () => {
    expect(await sections("{}", 1)).toEqual([]);
    expect(await sections('{"a":[', 2).then((found) => found)).toEqual([]);
    expect(await sections('{"a":[{"b":1}\n,\n{"b":2}],"c":"d"}', 4)).toEqual([{ key: "a", row: { b: 1 } }, { key: "a", row: { b: 2 } }, { key: "a", end: true }, { key: "c", value: "d" }]);
  });
});

describe("CSV cells", () => {
  it("quotes what needs it and leaves missing values empty", () => {
    expect([null, undefined, 0, 12.5, true, false, "plain", "a,b", 'say "hi"', "two\nlines", " padded "].map(csvCell)).toEqual(["", "", "0", "12.5", "true", "false", "plain", '"a,b"', '"say ""hi"""', '"two\nlines"', '" padded "']);
    expect(csvCell({ a: [1, 2] })).toBe('"{""a"":[1,2]}"');
    expect(csvCell([])).toBe("[]");
  });

  it("stops a spreadsheet from running text as a formula, and leaves numbers alone", () => {
    expect(["=SUM(A1)", "+49 170", "-x", "@cmd", "-5", "+3.2", -5].map(csvCell)).toEqual(["'=SUM(A1)", "'+49 170", "'-x", "'@cmd", "-5", "+3.2", "-5"]);
  });

  it("widens lines written before a column appeared", () => {
    expect(padCsvLines('a,b\n"x,1\ny",2,3\n\n', 4)).toBe('a,b,,\n"x,1\ny",2,3,\n,,,\n');
  });

  it("widens lines the same way when the text arrives in pieces of any size", () => {
    const text = 'ä,"b,\n""ü"\nlong,line,with,five,cells\n\n"q"\n';
    const whole = padCsvLines(text, 4);
    expect(whole).toBe('ä,"b,\n""ü",,\nlong,line,with,five,cells\n,,,\n"q",,,\n');
    const bytes = Buffer.from(text);
    for (const size of [1, 2, 3, 5]) {
      const pad = csvPadder(4);
      const pieces: Buffer[] = [];
      for (let at = 0; at < bytes.length; at += size) pieces.push(pad(bytes.subarray(at, at + size)));
      expect(Buffer.concat(pieces).toString()).toBe(whole);
    }
  });
});

describe("the zip writer", () => {
  const files = [
    { name: "README.txt", data: Buffer.from("Hello\r\n") },
    { name: "tabelle-ä.csv", data: Buffer.from("a,b\n".repeat(50_000)) },
    { name: "empty.csv", data: Buffer.alloc(0) },
  ];
  async function build(options: ConstructorParameters<typeof ZipWriter>[0]) {
    const zip = new ZipWriter(options);
    const parts: Buffer[] = [];
    // Content arrives in pieces, as it does from a file.
    for (const file of files) parts.push(...(await collect(zip.entry(file.name, [file.data.subarray(0, 10), file.data.subarray(10)]))));
    parts.push(...zip.end());
    return Buffer.concat(parts);
  }

  it("writes an archive that reads back, small or with the large-archive records", async () => {
    for (const forceZip64 of [false, true]) {
      const archive = await build({ modified: new Date("2026-12-02T10:00:00Z"), forceZip64 });
      const read = unzip(archive);
      expect([...read.keys()]).toEqual(files.map((file) => file.name));
      for (const file of files) expect(read.get(file.name)!.equals(file.data)).toBe(true);
      expect(archive.length).toBeLessThan(5000);
      // Kept for a check with a real unzip program (see the report); not part of the assertions.
      if (process.env.KEEP_TEST_ZIPS) {
        mkdirSync(process.env.KEEP_TEST_ZIPS, { recursive: true });
        writeFileSync(`${process.env.KEEP_TEST_ZIPS}/writer-${forceZip64 ? "zip64" : "plain"}.zip`, archive);
      }
    }
  });

  it("hands out compressed data while the content is still arriving", async () => {
    const zip = new ZipWriter();
    let produced = 0;
    let seenBeforeEnd = 0;
    async function* content() {
      for (let piece = 0; piece < 20; piece++) {
        yield Buffer.from(`${piece},`.repeat(20_000));
        if (piece === 10) seenBeforeEnd = produced;
      }
    }
    for await (const part of zip.entry("big.csv", content())) produced += part.length;
    expect(seenBeforeEnd).toBeGreaterThan(30);
  });
});

type Api = Awaited<ReturnType<typeof t.signIn>>;
const download = async (api: Api) => {
  const response = await api("/api/account/export-csv");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/zip");
  expect(response.headers.get("content-disposition")).toBe('attachment; filename="supabody-export.zip"');
  expect(response.headers.get("cache-control")).toBe("no-store");
  const archive = Buffer.from(await response.arrayBuffer());
  if (process.env.KEEP_TEST_ZIPS) {
    mkdirSync(process.env.KEEP_TEST_ZIPS, { recursive: true });
    writeFileSync(`${process.env.KEEP_TEST_ZIPS}/export-${Date.now()}.zip`, archive);
  }
  return unzip(archive);
};
const table = (files: Map<string, Buffer>, name: string) => {
  const data = files.get(name);
  if (!data) throw new Error(`${name} is not in the archive; it holds ${[...files.keys()].join(", ")}`);
  expect(data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
  const parsed = parseCsv(data.toString("utf8"), { delimiter: "," });
  return { headers: parsed.headers, rows: parsed.rows, records: parsed.rows.map((row) => Object.fromEntries(parsed.headers.map((header, index) => [header, row[index] ?? ""]))) };
};

const SERVINGS = `Day,Time,Group,Food Name,Amount,Energy (kcal),Sodium (mg),Carbs (g),Fat (g),Protein (g)
2026-03-02,7:40 AM,Breakfast,"Oats, rolled, dry",60.00 g,227.40,3.60,40.62,3.90,7.92
2026-03-02,12:55 PM,Lunch,Lentil soup,1.50 cup,279.00,1140.00,40.50,5.40,18.00
`;

describe("the export as CSV files", () => {
  it("needs a signed-in user", async () => {
    expect((await t.app.request("/api/account/export-csv")).status).toBe(401);
  });

  it("holds the same data as the JSON export, one file per kind of record, with a README that covers every file and column", async () => {
    const user = await t.createUser("csv@example.com", ["nutrition", "body", "activity", "assistant_access"]);
    await user.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: "Europe/Helsinki", displayName: "Ada" }) });
    const { call } = await t.connectAssistant(user.api);
    const logged = await call<any>("log_meal", {
      at: "2026-11-30T07:30", mealType: "breakfast", name: "=Usual, \"big\" one", note: "Before the long run",
      items: [
        { name: "Toast, 2 slices", quantity: 2, unit: "slice", source: "label", energyKcal: 190, proteinG: 7, carbsG: 36, fatG: 2, fibreG: 3, sugarG: 3, addedSugarG: 2, saturatedFatG: 0.5, sodiumMg: 340 },
        { name: "Coffee, black", quantity: 250, unit: "ml", energyKcal: 2, proteinG: 0.3, carbsG: 0, fatG: 0, fibreG: 0, sugarG: 0, addedSugarG: 0, saturatedFatG: 0, sodiumMg: 5, caffeineMg: 95, otherNutrients: { potassium: 116 } },
      ],
    });
    const removed = await call<any>("log_meal", { at: "2026-11-30T20:00", items: [{ name: "Mistake", energyKcal: 500, proteinG: 1, carbsG: 2, fatG: 3 }] });
    await call("delete_meal", { id: removed.meal.id });
    await call("log_meal", { at: "2026-12-01T13:00", mealType: "lunch", name: "Canteen", totals: { energyKcal: 700, proteinG: 30, carbsG: 80, fatG: 25 } });
    const imported = await call<any>("import_meals", { csv: SERVINGS });
    await call("log_water", { volumeMl: 500, at: "2026-11-30T08:00" });
    await call("save_note", { title: "Knee", body: "Left knee sore after long runs" });
    const tomorrow = new Date(Date.parse(`${localDateInZone(new Date(), "Europe/Helsinki")}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    await call("plan_meal", { meals: [{ plannedFor: `${tomorrow}T12:00`, name: "Planned lunch", items: [{ name: "Soup", energyKcal: 300, proteinG: 12, carbsG: 30, fatG: 10, otherNutrients: { potassium: 400 } }] }] });
    const upload = await user.api("/api/imports?filename=ride.fit", {
      method: "PUT", headers: { "content-type": "application/octet-stream" },
      body: buildFit({ start: new Date("2026-06-14T07:30:00Z"), seconds: 600, power: () => 200, heartRate: () => 150, lapsAt: [300] }),
    });
    expect(upload.status).toBe(200);

    const json = (await (await user.api("/api/account/export")).json()) as Record<string, any>;
    const files = await download(user.api);
    const names = [...files.keys()];
    expect(names.at(-1)).toBe("README.txt");

    // Every section of the JSON export is there: a list or record as a file with as many lines, a single value in export_info.csv.
    const info = table(files, "export_info.csv").records;
    for (const [key, value] of Object.entries(json)) {
      const file = `${snake(key)}.csv`;
      if (Array.isArray(value)) {
        if (value.length === 0) expect(names).not.toContain(file);
        else expect([key, table(files, file).rows.length]).toEqual([key, value.length]);
      } else if (value !== null && typeof value === "object") expect([key, table(files, file).rows.length]).toEqual([key, 1]);
      else if (value !== null) expect(info.find((line) => line.key === key)?.value).toBe(key === "exportedAt" ? info.find((line) => line.key === key)?.value : String(value));
    }
    expect(json.meals).toHaveLength(5);
    expect(json.plannedMeals).toHaveLength(1);
    expect(table(files, "planned_meal_items.csv").records).toMatchObject([{ name: "Soup", energy_kcal: "300", other_nutrients_potassium: "400", nutrient_sources_energy_kcal: "estimate" }]);
    expect(json.mealImports).toHaveLength(1);
    expect(json.mealImports[0]).toMatchObject({ id: imported.importId, app: "cronometer", meals: 2 });
    expect(json.mealImports[0].mealIds).toHaveLength(2);
    expect(json.workouts).toHaveLength(1);

    const account = table(files, "account.csv").records[0]!;
    expect(account).toMatchObject({ id: user.userId, email: "csv@example.com" });
    expect(table(files, "profile.csv").records[0]).toMatchObject({ display_name: "Ada", time_zone: "Europe/Helsinki" });

    // Meals with their items in a file of their own; where each figure came from stands beside it.
    const meals = table(files, "meals.csv").records;
    const breakfast = meals.find((meal) => meal.id === logged.meal.id)!;
    expect(breakfast).toMatchObject({ name: "'=Usual, \"big\" one", meal_type: "breakfast", note: "Before the long run", local_date: "2026-11-30", start_at: "2026-11-30T05:30:00.000Z", utc_offset_seconds: "7200", deleted_at: "" });
    expect(breakfast.items).toBeUndefined();
    expect(meals.find((meal) => meal.id === removed.meal.id)!.deleted_at).toMatch(/^20/);
    const items = table(files, "meal_items.csv").records;
    expect(items).toHaveLength(json.meals.reduce((sum: number, meal: any) => sum + meal.items.length, 0));
    const [toast, coffee] = items.filter((item) => item.meal_id === logged.meal.id);
    expect(toast).toMatchObject({ position: "0", name: "Toast, 2 slices", quantity: "2", unit: "slice", energy_kcal: "190", sodium_mg: "340", nutrient_sources_energy_kcal: "label", caffeine_mg: "", nutrient_sources_caffeine_mg: "", other_nutrients_potassium: "" });
    expect(coffee).toMatchObject({ position: "1", caffeine_mg: "95", fat_g: "0", nutrient_sources_caffeine_mg: "estimate", other_nutrients_potassium: "116" });
    expect(items.filter((item) => item.nutrient_sources_energy_kcal === "import_cronometer")).toHaveLength(2);
    expect(table(files, "meal_import_meals.csv").records.map((line) => line.meal_import_id)).toEqual([imported.importId, imported.importId]);
    expect(table(files, "water.csv").records[0]).toMatchObject({ volume_ml: "500" });
    expect(table(files, "notes.csv").records[0]).toMatchObject({ title: "Knee" });

    // The workout's recording as one line per sample, missing readings empty.
    const workout = table(files, "workouts.csv").records[0]!;
    expect(workout.streams).toBeUndefined();
    expect(workout.laps).toBeUndefined();
    expect(table(files, "workout_laps.csv").records.map((lap) => lap.workout_id)).toEqual([workout.id, workout.id]);
    const streams = table(files, "workout_streams.csv");
    const length = Math.max(...Object.values(json.workouts[0].streams as Record<string, unknown[]>).map((values) => values.length));
    expect(streams.rows).toHaveLength(length);
    expect(length).toBeGreaterThan(500);
    const sample = streams.records[100]!;
    expect(sample).toMatchObject({ workout_id: workout.id, sample: "100" });
    for (const [channel, values] of Object.entries(json.workouts[0].streams as Record<string, Array<number | null>>)) {
      expect([channel, sample[snake(channel)]]).toEqual([channel, values[100] === null || values[100] === undefined ? "" : String(values[100])]);
    }

    // Changes made by assistants, with their before and after as JSON text.
    const changes = table(files, "assistant_changes.csv").records;
    expect(changes.map((change) => change.tool)).toEqual(expect.arrayContaining(["log_meal", "delete_meal", "import_meals", "log_water", "save_note"]));
    expect(JSON.parse(changes.find((change) => change.tool === "import_meals")!.after!)).toEqual({ app: "cronometer", meals: 2 });

    // No secret leaves with the archive.
    const everything = [...files.values()].map((data) => data.toString("utf8")).join("\n");
    expect(everything).not.toMatch(/credentials|access_token|refresh_token|password|secret_hash/i);

    // The README names every file, and every column of every file.
    const readme = files.get("README.txt")!.toString("utf8");
    expect(readme).toMatch(/^Supabody data export\r\n/);
    expect(readme).toContain("An empty cell means \"not recorded\"");
    expect(readme).toContain("import_cronometer: imported from Cronometer");
    expect(readme).toContain("label: read off the pack's nutrition label");
    for (const name of names.filter((file) => file !== "README.txt")) {
      expect(readme).toContain(`\r\n${name}  (${table(files, name).rows.length} line`);
      const part = readme.slice(readme.indexOf(`\r\n${name}  (`));
      for (const header of table(files, name).headers) expect([name, part.includes(`\r\n  - ${header}`)]).toEqual([name, true]);
    }
    // The files a person is most likely to open are explained column by column.
    for (const name of ["food_diary.csv", "meals.csv", "meal_items.csv", "water.csv"]) {
      const start = readme.indexOf(`\r\n${name}  (`);
      const part = readme.slice(start, readme.indexOf("\r\n\r\n", start + 4));
      const bare = part.split("\r\n").filter((line) => /^ {2}- [a-z0-9_]+$/.test(line));
      expect([name, bare]).toEqual([name, []]);
    }
  });

  it("writes a food diary that imports again, into another account, with every figure and its source", async () => {
    const source = await t.createUser("from@example.com", ["nutrition", "assistant_access"]);
    await source.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: "Europe/Helsinki" }) });
    const from = await t.connectAssistant(source.api);
    await from.call("log_meal", {
      at: "2026-11-30T07:30", mealType: "breakfast", name: "=Morning", note: "-ish early",
      items: [
        { name: "Toast, 2 slices", quantity: 2, unit: "slice", source: "label", sources: { addedSugarG: "estimate" }, energyKcal: 190, proteinG: 7, carbsG: 36, fatG: 2, fibreG: 3, sugarG: 3, addedSugarG: 2, saturatedFatG: 0.5, sodiumMg: 340 },
        { name: "Coffee, black", quantity: 250, unit: "ml", source: "user", energyKcal: 2, proteinG: 0.3, carbsG: 0, fatG: 0, fibreG: 0, sugarG: 0, addedSugarG: 0, saturatedFatG: 0, sodiumMg: 5, caffeineMg: 95, otherNutrients: { potassium: 116 } },
      ],
    });
    await from.call("log_meal", { at: "2026-12-01T13:00", mealType: "lunch", name: "Canteen", totals: { energyKcal: 700, proteinG: 30, carbsG: 80, fatG: 25 } });
    await from.call("import_meals", { csv: SERVINGS });
    const gone = await from.call<any>("log_meal", { at: "2026-12-01T20:00", items: [{ name: "Mistake", energyKcal: 500, proteinG: 1, carbsG: 2, fatG: 3 }] });
    await from.call("delete_meal", { id: gone.meal.id });

    const files = await download(source.api);
    const diary = files.get("food_diary.csv")!.toString("utf8");
    const lines = table(files, "food_diary.csv").records;
    // Deleted meals are not in the diary file.
    expect(lines.map((line) => line.item_name)).toEqual(["Oats, rolled, dry", "Lentil soup", "Toast, 2 slices", "Coffee, black", expect.any(String)]);
    expect(lines[2]).toMatchObject({ date: "2026-11-30", time: "07:30:00", utc_offset_seconds: "7200", time_zone: "Europe/Helsinki", meal_type: "breakfast", meal_name: "'=Morning", note: "'-ish early", totals_only: "false", energy_kcal: "190", energy_kcal_source: "label", added_sugar_g_source: "estimate", caffeine_mg: "" });
    expect(lines[3]).toMatchObject({ caffeine_mg: "95", caffeine_mg_source: "user", potassium_mg: "116" });
    expect(lines[4]).toMatchObject({ totals_only: "true", meal_name: "Canteen", energy_kcal: "700" });
    expect(lines[0]).toMatchObject({ energy_kcal_source: "import_cronometer" });

    // The shared reader recognises the file as Supabody's own.
    const read = readDiaryCsv(diary);
    expect(read).toMatchObject({ app: "supabody", usable: true, problems: [] });
    expect(read.meals).toHaveLength(4);

    // In the account it came from, everything is already there.
    expect(await from.call<any>("preview_meal_import", { csv: diary })).toMatchObject({ app: "supabody", wouldImport: 0, alreadyImported: 4 });

    const target = await t.createUser("to@example.com", ["nutrition", "assistant_access"]);
    await target.api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: "America/New_York" }) });
    const to = await t.connectAssistant(target.api);
    const imported = await to.call<any>("import_meals", { csv: diary });
    expect(imported).toMatchObject({ imported: 4, failed: 0, source: "import_supabody" });
    expect(imported.linesWithProblems).toBeUndefined();
    const all = async (call: typeof from.call) => ({
      meals: [...(await call<any>("list_meals", { from: "2026-03-02", to: "2026-03-02", detail: "full" })).meals, ...(await call<any>("list_meals", { from: "2026-11-30", to: "2026-12-01", detail: "full" })).meals],
    });
    const theirs = await all(from.call);
    const mine = await all(to.call);
    const comparable = (meal: any) => ({
      date: meal.date, localTime: meal.localTime, mealType: meal.mealType, name: meal.name, note: meal.note, totals: meal.totals, incomplete: meal.incomplete,
      items: meal.items?.map((item: any) => ({ name: item.name, quantity: item.quantity, unit: item.unit, nutrients: item.nutrients, otherNutrients: item.otherNutrients })),
    });
    expect(mine.meals.map(comparable)).toEqual(theirs.meals.map(comparable));
    // The times are the ones the meals were eaten at, not shifted into the new account's zone.
    expect(mine.meals[2]).toMatchObject({ localTime: "2026-11-30T07:30", name: "=Morning", note: "-ish early" });
    // A figure keeps the source the export states when an entry can state it itself; the rest is marked as imported.
    const breakfast = mine.meals[2];
    expect(breakfast.items[0].sources).toMatchObject({ label: expect.arrayContaining(["energyKcal"]), estimate: ["addedSugarG"] });
    expect(breakfast.items[1].sources).toBe("user");
    expect(mine.meals[0].sources).toBe("import_supabody");
    expect(await to.call<any>("import_meals", { csv: diary })).toMatchObject({ imported: 0, alreadyImported: 4 });
  });

  it("leaves no temporary files behind, also when the download is cut off", async () => {
    const user = await t.createUser("tidy@example.com", ["nutrition", "assistant_access"]);
    const { call } = await t.connectAssistant(user.api);
    await call("import_meals", { csv: SERVINGS });
    const left = () => readdirSync(tmpdir()).filter((name) => name.startsWith("supabody-export-"));
    const before = left();
    await download(user.api);
    expect(left()).toEqual(before);
    const response = await user.api("/api/account/export-csv");
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(left()).toEqual(before);
  });

  it("splits a long table into parts that each have the header", async () => {
    // Under the row limit of spreadsheet programs.
    expect(PART_ROWS).toBeLessThan(1_048_576);
    const user = await t.createUser("parts-csv@example.com", ["activity"]);
    const upload = await user.api("/api/imports?filename=ride.fit", {
      method: "PUT", headers: { "content-type": "application/octet-stream" },
      body: buildFit({ start: new Date("2026-06-14T07:30:00Z"), seconds: 250, power: () => 200, heartRate: () => 150 }),
    });
    expect(upload.status).toBe(200);
    const json = (await (await user.api("/api/account/export")).json()) as Record<string, any>;
    const length = Math.max(...Object.values(json.workouts[0].streams as Record<string, unknown[]>).map((values) => values.length));
    const archive = Buffer.concat(await collect(exportCsvStream(t.db, user.userId, { partRows: 100 }) as unknown as AsyncIterable<Buffer>));
    const files = unzip(archive);
    const parts = [...files.keys()].filter((name) => name.startsWith("workout_streams"));
    expect(parts).toEqual(["workout_streams.csv", "workout_streams-2.csv", "workout_streams-3.csv"].slice(0, Math.ceil(length / 100)));
    const all = parts.flatMap((name) => table(files, name).records);
    expect(all).toHaveLength(length);
    expect(all.map((line) => line.sample)).toEqual(Array.from({ length }, (_, index) => String(index)));
    expect(table(files, parts[1]!).headers).toEqual(table(files, parts[0]!).headers);
    expect(files.get("README.txt")!.toString()).toContain(`\r\n${parts.join(", ")}  (${length} lines)`);
  });

  it("splits a table by its size in bytes too, so one file can never outgrow what a zip entry holds", async () => {
    // Far under the 4 GiB a single file in the archive may have.
    expect(PART_BYTES).toBeLessThanOrEqual(2 ** 32 / 2);
    const user = await t.createUser("bytes-csv@example.com", ["activity", "assistant_access"]);
    const upload = await user.api("/api/imports?filename=ride.fit", {
      method: "PUT", headers: { "content-type": "application/octet-stream" },
      body: buildFit({ start: new Date("2026-06-14T07:30:00Z"), seconds: 250, power: () => 200, heartRate: () => 150 }),
    });
    expect(upload.status).toBe(200);
    // Text of more bytes than characters, and one note far larger than the threshold.
    const { call } = await t.connectAssistant(user.api);
    for (const body of ["Fünf Kilometer – müde Beine", "x".repeat(1500), "y".repeat(1500), "Ruhetag"]) await call("save_note", { title: "Tag", body });

    const limit = 1000;
    const whole = unzip(Buffer.concat(await collect(exportCsvStream(t.db, user.userId) as unknown as AsyncIterable<Buffer>)));
    const files = unzip(Buffer.concat(await collect(exportCsvStream(t.db, user.userId, { partBytes: limit }) as unknown as AsyncIterable<Buffer>)));
    for (const name of ["workout_streams", "notes"]) {
      expect([...whole.keys()].filter((file) => file.startsWith(`${name}-`))).toEqual([]);
      const parts = [...files.keys()].filter((file) => file === `${name}.csv` || file.startsWith(`${name}-`));
      expect(parts.length).toBeGreaterThan(1);
      expect(parts).toEqual(parts.map((_, index) => (index === 0 ? `${name}.csv` : `${name}-${index + 1}.csv`)));
      const bodies = parts.map((part) => {
        const data = files.get(part)!;
        return data.subarray(data.indexOf(0x0a) + 1);
      });
      const lines = table(whole, `${name}.csv`).rows.length;
      for (const [index, body] of bodies.entries()) {
        // Every part but the last reached the size, and went over it by less than its last line.
        if (index < bodies.length - 1) expect(body.length).toBeGreaterThanOrEqual(limit);
        const lastLine = body.length - (body.lastIndexOf(0x0a, body.length - 2) + 1);
        expect(body.length - lastLine).toBeLessThan(limit);
      }
      // Nothing is lost or repeated: the parts put together are the unsplit file.
      expect(Buffer.concat(bodies).equals(whole.get(`${name}.csv`)!.subarray(whole.get(`${name}.csv`)!.indexOf(0x0a) + 1))).toBe(true);
      expect(parts.flatMap((part) => table(files, part).rows)).toHaveLength(lines);
      for (const part of parts) expect(table(files, part).headers).toEqual(table(whole, `${name}.csv`).headers);
    }
    // The note larger than the threshold is a part of its own.
    expect([...files.keys()].filter((file) => file.startsWith("notes")).some((part) => table(files, part).rows.length === 1 && files.get(part)!.length > 1500)).toBe(true);
    expect(files.get("README.txt")!.toString()).toMatch(/A file with more than 500000 lines or about 1 MB of text is split into parts/);
  });
});
