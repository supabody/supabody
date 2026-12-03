import { describe, expect, it } from "vitest";
import {
  CsvFileError, decodeText, detectDateOrder, detectDecimalComma, detectDelimiter, detectEnergyUnit, isTotalsRow, kcalFrom, looksBinary, parseCsv, readAmount, readDate, readHeader, readNumber,
  readTime,
} from "./diary-csv.js";

const utf8 = (text: string) => Uint8Array.from(encodeURIComponent(text).replace(/%([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), (char) => char.charCodeAt(0));
function utf16(text: string, bigEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes.set(bigEndian ? [0xfe, 0xff] : [0xff, 0xfe]);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes.set(bigEndian ? [code >> 8, code & 0xff] : [code & 0xff, code >> 8], 2 + i * 2);
  }
  return bytes;
}

describe("decoding a file", () => {
  it("reads UTF-8 with and without a byte-order mark", () => {
    expect(decodeText(utf8("Date,Käse\n"))).toEqual({ text: "Date,Käse\n", encoding: "utf-8" });
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("Date,Käse")]))).toEqual({ text: "Date,Käse", encoding: "utf-8-bom" });
  });

  it("reads UTF-16 in both byte orders", () => {
    expect(decodeText(utf16("Datum;Müsli", false))).toEqual({ text: "Datum;Müsli", encoding: "utf-16le" });
    expect(decodeText(utf16("Datum;Müsli", true))).toEqual({ text: "Datum;Müsli", encoding: "utf-16be" });
  });

  it("falls back to Windows-1252 for bytes that are not UTF-8", () => {
    // "Käse" as an old spreadsheet program saves it: ä is the single byte 0xE4.
    expect(decodeText(new Uint8Array([0x4b, 0xe4, 0x73, 0x65]))).toEqual({ text: "Käse", encoding: "windows-1252" });
  });

  it("refuses spreadsheets and other binary files with a message that says what to do", () => {
    const xlsx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0]);
    const xls = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]);
    expect(looksBinary(xlsx)).toBe(true);
    expect(looksBinary(xls)).toBe(true);
    expect(looksBinary(new Uint8Array([65, 0, 66]))).toBe(true);
    expect(looksBinary(utf16("a,b", false))).toBe(false);
    expect(() => decodeText(xlsx)).toThrow(CsvFileError);
    expect(() => parseCsv(xlsx)).toThrow(/save it as CSV/);
    expect(() => parseCsv("a,b\n1,\u00002")).toThrow(CsvFileError);
  });

  it("drops a byte-order mark that survived as a character", () => {
    expect(parseCsv("﻿Date,Food\n2026-01-02,Egg").headers).toEqual(["Date", "Food"]);
  });
});

describe("splitting text into rows", () => {
  it("handles quotes: delimiters, doubled quotes and line breaks inside a cell", () => {
    const table = parseCsv('Date,Food,Note\r\n2026-01-02,"Bread, rye","said ""fresh""\nand warm"\r\n2026-01-03,Egg,\r\n');
    expect(table.rows).toEqual([
      ["2026-01-02", "Bread, rye", 'said "fresh"\nand warm'],
      ["2026-01-03", "Egg", ""],
    ]);
    // The second entry starts on line 4 of the file: the quoted line break counts.
    expect(table.lines).toEqual([2, 4]);
  });

  it("keeps a quote that appears inside an unquoted cell", () => {
    expect(parseCsv('Food,Size\nPizza 12" thin,1\n').rows).toEqual([['Pizza 12" thin', "1"]]);
  });

  it("reads old Mac line endings and a last line without a line break", () => {
    expect(parseCsv("a,b\r1,2\r3,4").rows).toEqual([["1", "2"], ["3", "4"]]);
  });

  it("finds the delimiter outside quotes", () => {
    expect(detectDelimiter("Date;Food;kcal\n2026-01-02;\"Bread, rye, with butter, salt\";210\n")).toBe(";");
    expect(detectDelimiter("Date\tFood\n2026-01-02\tEgg, boiled\n")).toBe("\t");
    expect(detectDelimiter("Date|Food\n2026-01-02|Egg\n")).toBe("|");
    expect(detectDelimiter("Date,Food\n2026-01-02,Egg\n")).toBe(",");
    expect(detectDelimiter("just one column\nvalue\n")).toBe(",");
  });

  it("honours a delimiter and decimal mark that the caller sets", () => {
    const table = parseCsv("a;b\n1,5;2\n", { delimiter: ",", decimalComma: false });
    expect(table.headers).toEqual(["a;b"]);
    expect(table.decimalComma).toBe(false);
  });

  it("skips empty rows and rows of sums, and counts them", () => {
    const table = parseCsv("Date,Meal,Calories\n\n2026-01-02,Lunch,500\n,,\nTotals,,500\nDaily Total:,,500\nAverage,,500\n");
    expect(table.rows).toEqual([["2026-01-02", "Lunch", "500"]]);
    expect(table.skipped).toEqual({ blank: 1, totals: 3 });
    expect(isTotalsRow(["", "Total", "5"])).toBe(true);
    expect(isTotalsRow(["Total Greek yoghurt", "5"])).toBe(false);
  });

  it("pads short rows, cuts long ones and says how many were uneven", () => {
    const table = parseCsv("a,b,c\n1,2\n1,2,3,4\n1,2,3\n");
    expect(table.rows).toEqual([["1", "2", ""], ["1", "2", "3"], ["1", "2", "3"]]);
    expect(table.unevenRows).toBe(2);
  });

  it("ignores an empty last column made by trailing delimiters", () => {
    const table = parseCsv("a;b;\n1;2;\n3;4;\n");
    expect(table.headers).toEqual(["a", "b"]);
    expect(table.unevenRows).toBe(0);
  });

  it("keeps duplicate header names apart by position", () => {
    const table = parseCsv("Food,Amount,Amount\nEgg,2,pieces\n");
    expect(table.headers).toEqual(["Food", "Amount", "Amount"]);
    expect(table.rows[0]).toEqual(["Egg", "2", "pieces"]);
  });

  it("returns an empty table for an empty file", () => {
    expect(parseCsv("")).toMatchObject({ headers: [], rows: [] });
    expect(parseCsv("\n\n  \n")).toMatchObject({ headers: [], rows: [] });
  });
});

describe("numbers", () => {
  it("detects decimal commas from the cells", () => {
    expect(detectDecimalComma([["12,5", "3,25"], ["7", "1.234,5"]])).toBe(true);
    expect(detectDecimalComma([["12.5", "3.25"], ["1,234.5", "7"]])).toBe(false);
    // 1,234 could be a thousands mark: it proves nothing.
    expect(detectDecimalComma([["1,234", "2,500"]])).toBe(false);
    expect(parseCsv("Datum;Eiweiß (g)\n01.02.2026;12,5\n").decimalComma).toBe(true);
    expect(parseCsv('Date,Protein\n2026-02-01,"12,5"\n').decimalComma).toBe(true);
  });

  it("reads numbers in both conventions", () => {
    expect(readNumber("12.5")).toBe(12.5);
    expect(readNumber("1,234.5")).toBe(1234.5);
    expect(readNumber("1,234")).toBe(1234);
    expect(readNumber("12,5")).toBe(12.5);
    expect(readNumber("12,5", true)).toBe(12.5);
    expect(readNumber("1.234,5", true)).toBe(1234.5);
    expect(readNumber("1 234,5", true)).toBe(1234.5);
    expect(readNumber("-3")).toBe(-3);
    expect(readNumber("310 kcal")).toBe(310);
    expect(readNumber("<1")).toBe(1);
  });

  it("keeps a missing value missing, never zero", () => {
    for (const cell of ["", "  ", "-", "--", "n/a", "N/A", "null", "None", "NaN", undefined]) expect(readNumber(cell)).toBeNull();
    expect(readNumber("abc")).toBeNull();
    expect(readNumber("B12")).toBeNull();
    expect(readNumber("0")).toBe(0);
  });

  it("splits an amount from its unit", () => {
    expect(readAmount("58.00 g")).toEqual({ quantity: 58, unit: "g" });
    expect(readAmount("1,5 Tasse", true)).toEqual({ quantity: 1.5, unit: "Tasse" });
    expect(readAmount("2")).toEqual({ quantity: 2, unit: null });
    expect(readAmount("a handful")).toEqual({ quantity: null, unit: "a handful" });
    expect(readAmount("n/a")).toEqual({ quantity: null, unit: null });
  });
});

describe("headers", () => {
  it("separates the name from the unit it states", () => {
    expect(readHeader("Fat (g)")).toEqual({ key: "fat", unit: "g" });
    expect(readHeader("fat_g")).toEqual({ key: "fat", unit: "g" });
    expect(readHeader("Fat")).toEqual({ key: "fat", unit: null });
    expect(readHeader("Energy (kcal)")).toEqual({ key: "energy", unit: "kcal" });
    expect(readHeader("Brennwert [kJ]")).toEqual({ key: "brennwert", unit: "kJ" });
    expect(readHeader("B12 (Cobalamin) (µg)")).toEqual({ key: "b12_cobalamin", unit: "µg" });
    expect(readHeader("Selenium (mcg)")).toEqual({ key: "selenium", unit: "µg" });
    expect(readHeader("Vitamin A (IU)")).toEqual({ key: "vitamin_a", unit: "IU" });
    expect(readHeader("Trans-Fats (g)")).toEqual({ key: "trans_fats", unit: "g" });
  });

  it("folds accents and keeps words in brackets that are not units", () => {
    expect(readHeader("Eiweiß (g)").key).toBe("eiweiss");
    expect(readHeader("Gesättigte Fettsäuren").key).toBe("gesattigte_fettsauren");
    expect(readHeader("Food (constructor)")).toEqual({ key: "food_constructor", unit: null });
    expect(readHeader("  Food   Name ")).toEqual({ key: "food_name", unit: null });
  });
});

describe("dates", () => {
  it("settles day and month only from a number above 12", () => {
    expect(detectDateOrder(["05/06/2026", "18/06/2026"])).toEqual({ order: "dmy", certain: true });
    expect(detectDateOrder(["05/06/2026", "06/18/2026"])).toEqual({ order: "mdy", certain: true });
    expect(detectDateOrder(["2026-06-05", "2026-06-18"])).toEqual({ order: "ymd", certain: true });
    expect(detectDateOrder(["5 Jan 2026"])).toEqual({ order: "ymd", certain: true });
  });

  it("says when the order is a guess", () => {
    // Every date reads both ways.
    expect(detectDateOrder(["05/06/2026", "07/08/2026"])).toEqual({ order: "dmy", certain: false });
    // The column contradicts itself.
    expect(detectDateOrder(["18/06/2026", "06/18/2026"]).certain).toBe(false);
    // The only proof is in two-digit years, where the year's place was assumed.
    expect(detectDateOrder(["18/06/26"])).toEqual({ order: "dmy", certain: false });
    // Year-first mixed with other forms.
    expect(detectDateOrder(["2026-06-05", "18/06/2026"]).certain).toBe(false);
    // Nothing readable at all.
    expect(detectDateOrder(["soon", ""])).toEqual({ order: "ymd", certain: false });
  });

  it("reads dates in the column's order, with any separator", () => {
    expect(readDate("18/06/2026", "dmy")?.date).toBe("2026-06-18");
    expect(readDate("6/18/2026", "mdy")?.date).toBe("2026-06-18");
    expect(readDate("18.06.2026", "dmy")?.date).toBe("2026-06-18");
    expect(readDate("18-6-26", "dmy")?.date).toBe("2026-06-18");
    expect(readDate("2026/6/5", "dmy")?.date).toBe("2026-06-05");
    expect(readDate("20260605", "ymd")?.date).toBe("2026-06-05");
    expect(readDate("January 5, 2026", "ymd")?.date).toBe("2026-01-05");
    expect(readDate("Mon, 5 Jan 2026", "mdy")?.date).toBe("2026-01-05");
    expect(readDate("5. März 2026", "dmy")?.date).toBe("2026-03-05");
  });

  it("refuses dates that do not exist instead of rolling them over", () => {
    expect(readDate("31/02/2026", "dmy")).toBeNull();
    expect(readDate("2026-13-01", "ymd")).toBeNull();
    expect(readDate("18/06/2026", "mdy")).toBeNull();
    // Told year-first, there is no order to read this in.
    expect(readDate("18/06/2026", "ymd")).toBeNull();
    expect(readDate("yesterday", "dmy")).toBeNull();
    expect(readDate("", "dmy")).toBeNull();
    expect(readDate("29/02/2024", "dmy")?.date).toBe("2024-02-29");
  });

  it("keeps a time of day and an offset that share the date's cell", () => {
    expect(readDate("2026-06-18T08:30:00", "ymd")).toEqual({ date: "2026-06-18", time: "08:30:00", utcOffsetMinutes: null });
    expect(readDate("18/06/2026 8:30 PM", "dmy")).toEqual({ date: "2026-06-18", time: "20:30", utcOffsetMinutes: null });
    expect(readDate("2026-06-18T08:30:00+02:00", "ymd")).toEqual({ date: "2026-06-18", time: "08:30:00", utcOffsetMinutes: 120 });
    expect(readDate("2026-06-18 08:30:00.000Z", "ymd")).toEqual({ date: "2026-06-18", time: "08:30:00", utcOffsetMinutes: 0 });
    expect(readDate("2026-06-18T08:30-0530", "ymd")?.utcOffsetMinutes).toBe(-330);
  });
});

describe("times", () => {
  it("reads 24-hour and 12-hour times", () => {
    expect(readTime("9:15")).toBe("09:15");
    expect(readTime("09:15:30")).toBe("09:15:30");
    expect(readTime("9:15 AM")).toBe("09:15");
    expect(readTime("9:15pm")).toBe("21:15");
    expect(readTime("12:00 a.m.")).toBe("00:00");
    expect(readTime("12:05 PM")).toBe("12:05");
    expect(readTime("7.40 a.m.")).toBe("07:40");
    expect(readTime("23:59")).toBe("23:59");
  });

  it("refuses what is not a time", () => {
    for (const cell of ["24:00", "13:00 PM", "0:30 AM", "9:60", "noon", "", "9", undefined]) expect(readTime(cell)).toBeNull();
  });
});

describe("energy", () => {
  it("takes the unit from the header first", () => {
    expect(detectEnergyUnit("Energy (kJ)", [300])).toEqual({ unit: "kJ", from: "header" });
    expect(detectEnergyUnit("Brennwert kJ", [300])).toEqual({ unit: "kJ", from: "header" });
    expect(detectEnergyUnit("Calories", [9000])).toEqual({ unit: "kcal", from: "header" });
    expect(detectEnergyUnit("Energy (kcal)", [9000])).toEqual({ unit: "kcal", from: "header" });
    // A header naming both: the bracketed unit is the statement.
    expect(detectEnergyUnit("Calories (kJ)", [300])).toEqual({ unit: "kJ", from: "header" });
  });

  it("falls back to the values, and says so", () => {
    expect(detectEnergyUnit("Energy", [2800, 3100, 2650])).toEqual({ unit: "kJ", from: "values" });
    expect(detectEnergyUnit("Energy", [310, 540, 120])).toEqual({ unit: "kcal", from: "values" });
    expect(detectEnergyUnit("Energy", [])).toEqual({ unit: "kcal", from: "default" });
  });

  it("converts kilojoules to kilocalories", () => {
    expect(kcalFrom(1000, "kJ")).toBe(239);
    expect(kcalFrom(310.26, "kcal")).toBe(310.3);
  });
});

describe("files built to cost more than they should", () => {
  it("reads a header with a very long run of spaces at once", () => {
    const started = Date.now();
    expect(readHeader(`energy (${" ".repeat(1900)}x`)).toEqual({ key: "energy_x", unit: null });
    expect(readHeader("Fat ( g )")).toEqual({ key: "fat", unit: "g" });
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("refuses over-long cells, too many columns and a table too large to pad", () => {
    expect(() => parseCsv(`date,name\n2026-01-01,${"x".repeat(2001)}\n`)).toThrow(CsvFileError);
    expect(() => parseCsv(`${"a,".repeat(201)}a\n1\n`)).toThrow(/more than 200 columns/);
    // 150 columns and 20,000 short lines: under every text limit, but 3 million cells once padded.
    expect(() => parseCsv(`${"a,".repeat(149)}a\n${"x\n".repeat(20_000)}`)).toThrow(/too large/);
    expect(parseCsv(`date,kcal\n${"2026-01-01,100\n".repeat(5000)}`).rows).toHaveLength(5000);
  });
});
