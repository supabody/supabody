/**
 * Reading delimited text files that other apps export: bytes to text, text to a table,
 * and cells to numbers, dates and times. Pure and free of platform APIs beyond
 * TextDecoder, so the server, a widget in a chat and the web app read a file the same way.
 *
 * Columns are addressed by position everywhere: exports repeat header names.
 */

// The shared package compiles without DOM or Node types; both platforms provide this.
declare const TextDecoder: new (label?: string, options?: { fatal?: boolean }) => { decode(input: Uint8Array): string };

export const CSV_DELIMITERS = [",", ";", "\t", "|"] as const;
export type CsvDelimiter = (typeof CSV_DELIMITERS)[number];
export type TextEncoding = "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "windows-1252";

/** The file cannot be read as text at all; the message is meant for the person who chose it. */
export class CsvFileError extends Error {}

export interface CsvTable {
  /** Header text per column, trimmed. May hold duplicates and empty names. */
  headers: string[];
  /** Data rows, each exactly as long as the header row, cells trimmed. */
  rows: string[][];
  /** For each data row, the line of the file it starts on (1 = first line). */
  lines: number[];
  delimiter: CsvDelimiter;
  /** True when numbers are written like 12,5. */
  decimalComma: boolean;
  encoding: TextEncoding;
  /** Rows left out of `rows`: empty ones, and sums such as "Totals" that are not entries. */
  skipped: { blank: number; totals: number };
  /** Rows that had more or fewer cells than the header; they were padded or cut. */
  unevenRows: number;
}

// ---------- bytes to text ----------

/** Spreadsheet files and other binary data, which would otherwise "parse" into nonsense. */
export function looksBinary(bytes: Uint8Array): boolean {
  const [a, b, c, d] = bytes;
  if (a === 0x50 && b === 0x4b && (c === 0x03 || c === 0x05) && (d === 0x04 || d === 0x06)) return true; // zip, which is what .xlsx is
  if (a === 0xd0 && b === 0xcf && c === 0x11 && d === 0xe0) return true; // old .xls
  if ((a === 0xff && b === 0xfe) || (a === 0xfe && b === 0xff)) return false; // UTF-16 text has zero bytes by design
  return bytes.subarray(0, 2048).includes(0);
}

/**
 * Decodes a file's bytes. UTF-8 with or without a byte-order mark and UTF-16 with one are
 * recognised; bytes that are not valid UTF-8 are read as Windows-1252, which is what older
 * spreadsheet programs write.
 */
export function decodeText(bytes: Uint8Array): { text: string; encoding: TextEncoding } {
  if (looksBinary(bytes)) throw new CsvFileError("This is not a text file. If it is a spreadsheet (.xlsx or .xls), save it as CSV first.");
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: new TextDecoder("utf-16le").decode(bytes.subarray(2)), encoding: "utf-16le" };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: new TextDecoder("utf-16be").decode(bytes.subarray(2)), encoding: "utf-16be" };
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bom ? bytes.subarray(3) : bytes), encoding: bom ? "utf-8-bom" : "utf-8" };
  } catch {
    return { text: new TextDecoder("windows-1252").decode(bytes), encoding: "windows-1252" };
  }
}

// ---------- text to rows ----------

interface Record_ {
  cells: string[];
  line: number;
}

/**
 * Splits text into records. Works through the text one character at a time because a
 * quoted cell may hold the delimiter, doubled quotes and line breaks; `limit` stops early.
 */
function records(text: string, delimiter: string, limit = Infinity): Record_[] {
  const out: Record_[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  /** True once the current cell was opened with a quote: `"a"b` keeps the b, but a new quote does not reopen it. */
  let wasQuoted = false;
  let line = 1;
  let startLine = 1;
  let touched = false;
  const closeRecord = () => {
    cells.push(cell);
    if (touched) out.push({ cells, line: startLine });
    cells = [];
    cell = "";
    wasQuoted = false;
    touched = false;
  };
  for (let i = 0; i < text.length && out.length < limit; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') quoted = false;
      else {
        if (char === "\n") line++;
        cell += char;
      }
      continue;
    }
    if (char === "\r" || char === "\n") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      closeRecord();
      line++;
      startLine = line;
    } else if (char === delimiter) {
      cells.push(cell);
      cell = "";
      wasQuoted = false;
      touched = true;
    } else if (char === '"' && !wasQuoted && cell.trim() === "") {
      quoted = true;
      wasQuoted = true;
      touched = true;
      cell = "";
    } else {
      cell += char;
      touched = true;
    }
  }
  if (out.length < limit && (touched || cell !== "" || cells.length > 0)) closeRecord();
  return out;
}

const isBlank = (cells: string[]) => cells.every((cell) => cell.trim() === "");

/**
 * The delimiter whose cell count is the same on the most of the first lines, counted
 * outside quotes; among equals, the one giving more columns. A file with one column
 * reads as comma-separated.
 */
export function detectDelimiter(text: string): CsvDelimiter {
  let best: { delimiter: CsvDelimiter; agreeing: number; columns: number } | null = null;
  for (const delimiter of CSV_DELIMITERS) {
    const sample = records(text, delimiter, 12).filter((record) => !isBlank(record.cells));
    const columns = sample[0]?.cells.length ?? 1;
    if (columns < 2) continue;
    const agreeing = sample.filter((record) => record.cells.length === columns).length;
    if (!best || agreeing > best.agreeing || (agreeing === best.agreeing && columns > best.columns)) best = { delimiter, agreeing, columns };
  }
  return best?.delimiter ?? ",";
}

/** Words that mark a row as a sum of other rows. Imported, such a row would count everything twice. */
const TOTALS_WORDS = new Set(["total", "totals", "daily total", "daily totals", "grand total", "subtotal", "sub-total", "sum", "average", "averages", "summe", "gesamt", "durchschnitt"]);

export function isTotalsRow(cells: string[]): boolean {
  const first = cells.find((cell) => cell.trim() !== "");
  return first !== undefined && TOTALS_WORDS.has(first.trim().toLowerCase().replace(/:$/, ""));
}

/** Decimal commas show as 12,5 or 1.234,5; decimal points as 12.5. A comma before exactly three digits may be a thousands mark and proves nothing. */
export function detectDecimalComma(rows: string[][]): boolean {
  let comma = 0;
  let point = 0;
  for (const row of rows.slice(0, 200)) {
    for (const cell of row) {
      const value = cell.trim();
      if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(value) || (/^-?\d+,\d+$/.test(value) && !/,\d{3}$/.test(value))) comma++;
      else if (/^-?\d+\.\d+$/.test(value) || /^-?\d{1,3}(,\d{3})+\.\d+$/.test(value)) point++;
    }
  }
  return comma > point;
}

export interface CsvOptions {
  delimiter?: CsvDelimiter | undefined;
  decimalComma?: boolean | undefined;
}

/** Limits on what parseCsv accepts. Real diary exports have a few dozen columns and short cells. */
export const CSV_MAX_COLUMNS = 200;
export const CSV_MAX_CELL_CHARS = 2000;
/** Columns times lines: every row is padded to the header's width. */
export const CSV_MAX_CELLS = 2_000_000;

/** Reads a whole file: the first non-empty row is the header, the rest are data. */
export function parseCsv(input: string | Uint8Array, options: CsvOptions = {}): CsvTable {
  const decoded = typeof input === "string" ? { text: input, encoding: "utf-8" as TextEncoding } : decodeText(input);
  // A byte-order mark can survive as a character when the text was decoded elsewhere.
  const text = decoded.text.charCodeAt(0) === 0xfeff ? decoded.text.slice(1) : decoded.text;
  if (text.includes("\u0000")) throw new CsvFileError("This is not a text file. If it is a spreadsheet (.xlsx or .xls), save it as CSV first.");
  const delimiter = options.delimiter ?? detectDelimiter(text);
  const all = records(text, delimiter);
  // Bounds before any per-cell work: a crafted file must not cost more than a real one.
  for (const record of all) {
    if (record.cells.length > CSV_MAX_COLUMNS) throw new CsvFileError(`Line ${record.line} has more than ${CSV_MAX_COLUMNS} columns. This does not look like a food diary export.`);
    for (const cell of record.cells) if (cell.length > CSV_MAX_CELL_CHARS) throw new CsvFileError(`Line ${record.line} has a cell longer than ${CSV_MAX_CELL_CHARS} characters. This does not look like a food diary export.`);
  }
  const headerAt = all.findIndex((record) => !isBlank(record.cells));
  if (headerAt !== -1 && all[headerAt]!.cells.length * (all.length - headerAt) > CSV_MAX_CELLS) throw new CsvFileError("This file is too large to read in one go. Split it into parts, each starting with the header line.");
  const table: CsvTable = { headers: [], rows: [], lines: [], delimiter, decimalComma: options.decimalComma ?? false, encoding: decoded.encoding, skipped: { blank: 0, totals: 0 }, unevenRows: 0 };
  if (headerAt === -1) return table;
  table.headers = all[headerAt]!.cells.map((cell) => cell.trim());
  // A trailing delimiter on every line makes an empty last column; it carries nothing.
  while (table.headers.length > 1 && table.headers.at(-1) === "" && all.slice(headerAt + 1).every((record) => (record.cells[table.headers.length - 1] ?? "").trim() === "")) table.headers.pop();
  for (const record of all.slice(headerAt + 1)) {
    if (isBlank(record.cells)) table.skipped.blank++;
    else if (isTotalsRow(record.cells)) table.skipped.totals++;
    else {
      if (record.cells.length !== table.headers.length && !(record.cells.length > table.headers.length && isBlank(record.cells.slice(table.headers.length)))) table.unevenRows++;
      table.rows.push(table.headers.map((_, index) => (record.cells[index] ?? "").trim()));
      table.lines.push(record.line);
    }
  }
  table.decimalComma = options.decimalComma ?? detectDecimalComma(table.rows);
  return table;
}

// ---------- cells ----------

/** What exports write where there is no value. */
const EMPTY_WORDS = new Set(["", "-", "--", "—", "n/a", "na", "nan", "null", "none", "nil", "k.a."]);
export const isEmptyCell = (cell: string | undefined): boolean => cell === undefined || EMPTY_WORDS.has(cell.trim().toLowerCase());

/**
 * A number from a cell, or null when the cell holds none. Never zero for an empty cell:
 * a nutrient that was not tracked must stay missing. Units and other text around the
 * number are ignored ("310 kcal").
 */
export function readNumber(cell: string | undefined, decimalComma = false): number | null {
  if (isEmptyCell(cell)) return null;
  const match = /[-+]?[\d.,'\u00a0\u202f ]*\d/.exec(cell!.trim().replace(/^[<>~≈]\s*/, ""));
  const text = cell!.trim().replace(/^[<>~≈]\s*/, "");
  // Text before the number means the cell is a name ("B12"), not an amount.
  if (!match || /\p{L}/u.test(text.slice(0, match.index))) return null;
  let digits = match[0].replace(/['\u00a0\u202f ]/g, "");
  if (decimalComma) digits = digits.replace(/\./g, "").replace(",", ".");
  else if (/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(digits)) digits = digits.replace(/,/g, "");
  else digits = digits.replace(",", ".");
  const value = Number(digits);
  return Number.isFinite(value) ? value : null;
}

/** An amount with its unit in one cell, as in "58.00 g" or "1,5 cup". */
export function readAmount(cell: string | undefined, decimalComma = false): { quantity: number | null; unit: string | null } {
  if (isEmptyCell(cell)) return { quantity: null, unit: null };
  const match = /^([-+]?[\d.,]*\d)\s*(.*)$/.exec(cell!.trim());
  if (!match) return { quantity: null, unit: cell!.trim() };
  return { quantity: readNumber(match[1], decimalComma), unit: match[2]!.trim() || null };
}

// ---------- headers ----------

/** Units a header may state for its column, by how they are written. */
const HEADER_UNITS: Record<string, HeaderUnit> = {
  g: "g", gram: "g", grams: "g", gramm: "g", gr: "g", mg: "mg", milligrams: "mg", mcg: "µg", ug: "µg", "µg": "µg", "μg": "µg", kg: "kg",
  kcal: "kcal", kcals: "kcal", cal: "kcal", cals: "kcal", calories: "kcal", kj: "kJ", kjs: "kJ", kilojoules: "kJ", ml: "ml", iu: "IU", ie: "IU", "%": "%",
};
export type HeaderUnit = "g" | "mg" | "µg" | "kg" | "kcal" | "kJ" | "ml" | "IU" | "%";

export interface HeaderName {
  /** The name for comparing: lower case, accents folded, words joined by "_", the unit taken off. */
  key: string;
  /** The unit the header states, e.g. "Fat (g)", "sodium_mg", "Energie [kJ]". */
  unit: HeaderUnit | null;
}

const fold = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ß/g, "ss").replace(/[µμ]/g, "µ");

/** Splits a header into its name and the unit it states, so "Fat (g)", "fat_g" and "Fat" all name the same column. */
export function readHeader(header: string): HeaderName {
  let text = fold(header.trim());
  let unit: HeaderUnit | null = null;
  // No optional whitespace around the capture: overlapping quantifiers made this cubic on long runs of spaces.
  const bracketed = /[([]([^()[\]]*)[)\]]\s*$/.exec(text);
  const inside = bracketed?.[1]!.trim();
  if (bracketed && inside !== undefined && Object.hasOwn(HEADER_UNITS, inside)) {
    unit = HEADER_UNITS[inside]!;
    text = text.slice(0, bracketed.index);
  }
  let key = text.replace(/[^a-z0-9µ%]+/g, "_").replace(/^_+|_+$/g, "");
  if (!unit) {
    const suffix = /^(.+)_(g|mg|mcg|ug|µg|kcal|kj|ml)$/.exec(key);
    if (suffix) {
      key = suffix[1]!;
      unit = HEADER_UNITS[suffix[2]!]!;
    }
  }
  return { key: key.replace(/µ/g, "u"), unit };
}

// ---------- dates and times ----------

/** How a date column writes its dates. ymd covers every form that leads with a four-digit year. */
export type DateOrder = "ymd" | "dmy" | "mdy";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const TIME_PART = String.raw`(\d{1,2}[:.]\d{2}(?::\d{2})?(?:[.,]\d+)?\s*(?:[ap]\.?\s?m\.?)?)`;
const OFFSET_PART = String.raw`(z|[+-]\d{2}:?\d{2})`;
const TRAILING_TIME = new RegExp(String.raw`(?:t|,?\s+|\s+at\s+)${TIME_PART}\s*${OFFSET_PART}?$`, "i");

interface DateParts {
  /** The three numbers as written, year expanded. `a` and `b` are the two that are not the year, in file order. */
  year: number;
  a: number;
  b: number;
  /** ymd: the cell leads with the year, or names its month: nothing to decide. */
  fixed: { month: number; day: number } | null;
  twoDigitYear: boolean;
  time: string | null;
  offset: string | null;
}

// Two-digit years follow the POSIX rule: 69-99 are 19xx, 00-68 are 20xx.
const fullYear = (text: string) => (text.length <= 2 ? (Number(text) >= 69 ? 1900 : 2000) + Number(text) : Number(text));

function dateParts(cell: string | undefined): DateParts | null {
  if (isEmptyCell(cell)) return null;
  let text = cell!.trim();
  let time: string | null = null;
  let offset: string | null = null;
  const trailing = TRAILING_TIME.exec(text);
  if (trailing) {
    time = trailing[1]!;
    offset = trailing[2] ?? null;
    text = text.slice(0, trailing.index).trim();
  }
  text = text.replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i, "");
  const numeric = /^(\d{1,4})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{1,4})\.?$/.exec(text);
  if (numeric) {
    const [, first, second, third] = numeric as unknown as [string, string, string, string];
    if (first.length === 4) return { year: Number(first), a: Number(second), b: Number(third), fixed: { month: Number(second), day: Number(third) }, twoDigitYear: false, time, offset };
    if (first.length === 3 || third.length === 3) return null;
    return { year: fullYear(third), a: Number(first), b: Number(second), fixed: null, twoDigitYear: third.length <= 2, time, offset };
  }
  if (/^\d{8}$/.test(text)) {
    const fixed = { month: Number(text.slice(4, 6)), day: Number(text.slice(6, 8)) };
    return { year: Number(text.slice(0, 4)), a: fixed.month, b: fixed.day, fixed, twoDigitYear: false, time, offset };
  }
  // "5 Jan 2026", "January 5, 2026", "5. Januar 2026" (English and German month names share their first three letters, except March/Mai/Okt/Dez).
  const named = /^(?:(\d{1,2})\.?\s+([a-zä]{3,})\.?,?\s+(\d{4})|([a-zä]{3,})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}))$/i.exec(text);
  if (named) {
    const word = fold(named[2] ?? named[4]!).slice(0, 3).replace("mai", "may").replace("okt", "oct").replace("dez", "dec").replace("mrz", "mar");
    const month = MONTHS.indexOf(word) + 1;
    if (month === 0) return null;
    const day = Number(named[1] ?? named[5]);
    return { year: Number(named[3] ?? named[6]), a: day, b: month, fixed: { month, day }, twoDigitYear: false, time, offset };
  }
  return null;
}

/**
 * Works out the order of day and month from a whole column. Only a number above 12 settles
 * it; when no cell has one (every date reads both ways), when cells disagree, or when the
 * only proof is in dates with two-digit years, the answer is a guess and `certain` is
 * false: ask the person rather than file weeks of meals on the wrong days.
 */
export function detectDateOrder(cells: string[]): { order: DateOrder; certain: boolean } {
  let fixed = 0;
  let dayFirst = 0;
  let monthFirst = 0;
  let either = 0;
  let proofWithFullYear = 0;
  for (const cell of cells) {
    const parts = dateParts(cell);
    if (!parts) continue;
    if (parts.fixed) fixed++;
    else if (parts.a > 12 && parts.b > 12) continue;
    else if (parts.a > 12 || parts.b > 12) {
      if (parts.a > 12) dayFirst++;
      else monthFirst++;
      if (!parts.twoDigitYear) proofWithFullYear++;
    } else either++;
  }
  const open = dayFirst + monthFirst + either;
  if (open === 0) return { order: "ymd", certain: fixed > 0 };
  // Day first is the more common convention, so it is the guess when nothing decides.
  const order: DateOrder = monthFirst > dayFirst ? "mdy" : "dmy";
  // A column that mixes year-first dates with others was edited by hand or changed format part-way: never certain.
  if (fixed > 0) return { order: fixed >= open ? "ymd" : order, certain: false };
  return { order, certain: (dayFirst === 0) !== (monthFirst === 0) && proofWithFullYear > 0 };
}

const two = (value: number) => String(value).padStart(2, "0");

function realDate(year: number, month: number, day: number): string | null {
  if (year < 1000 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  // 31 February must not roll over into March.
  return probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day ? `${String(year).padStart(4, "0")}-${two(month)}-${two(day)}` : null;
}

export interface CellDate {
  /** YYYY-MM-DD. */
  date: string;
  /** HH:MM or HH:MM:SS (24-hour) when the cell also held a time of day. */
  time: string | null;
  /** Minutes east of UTC when the cell stated an offset ("+02:00", "Z"). */
  utcOffsetMinutes: number | null;
}

/**
 * Reads one date cell in the column's order. A cell that leads with a four-digit year or
 * names its month is read as written whatever the order says. Null when the cell is not
 * a date that exists.
 */
export function readDate(cell: string | undefined, order: DateOrder): CellDate | null {
  const parts = dateParts(cell);
  if (!parts) return null;
  let date: string | null;
  if (parts.fixed) date = realDate(parts.year, parts.fixed.month, parts.fixed.day);
  else if (order === "ymd") date = null;
  else date = order === "dmy" ? realDate(parts.year, parts.b, parts.a) : realDate(parts.year, parts.a, parts.b);
  if (!date) return null;
  const time = parts.time ? readTime(parts.time) : null;
  let utcOffsetMinutes: number | null = null;
  if (time && parts.offset) {
    const offset = parts.offset.toLowerCase();
    utcOffsetMinutes = offset === "z" ? 0 : (offset.startsWith("-") ? -1 : 1) * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(-2)));
  }
  return { date, time, utcOffsetMinutes };
}

/**
 * A time of day as 24-hour HH:MM or HH:MM:SS. Accepts "9:15", "09:15:30", "9:15 AM",
 * "9:15p", "9.15 a.m.". Null when it is not a time.
 */
export function readTime(cell: string | undefined): string | null {
  if (isEmptyCell(cell)) return null;
  const match = /^(\d{1,2})[:.](\d{2})(?::(\d{2}))?(?:[.,]\d+)?\s*(?:([ap])\.?\s?m?\.?)?$/i.exec(cell!.trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] === undefined ? null : Number(match[3]);
  const half = match[4]?.toLowerCase();
  if (minute > 59 || (second !== null && second > 59)) return null;
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (half === "p" ? 12 : 0);
  } else if (hour > 23) return null;
  return `${two(hour)}:${two(minute)}${second === null ? "" : `:${two(second)}`}`;
}

// ---------- energy ----------

export type EnergyUnit = "kcal" | "kJ";
/** One thermochemical kilocalorie is 4.184 kilojoules (the factor food labelling uses). */
export const KJ_PER_KCAL = 4.184;
export const kcalFrom = (value: number, unit: EnergyUnit): number => Number((unit === "kJ" ? value / KJ_PER_KCAL : value).toFixed(1));

/**
 * The unit of an energy column. What the header states decides. Without a statement the
 * values are looked at: a typical entry above 2500 would be an implausible single food in
 * kilocalories, so it is read as kilojoules. That is a weak sign (the ranges overlap), so
 * `from` says how the answer was reached and a preview should show converted figures.
 */
export function detectEnergyUnit(header: string, values: number[]): { unit: EnergyUnit; from: "header" | "values" | "default" } {
  const name = readHeader(header);
  if (name.unit === "kJ" || /(^|_)(kj|kilojoule|kilojoules|joule|joules)(_|$)/.test(name.key)) return { unit: "kJ", from: "header" };
  if (name.unit === "kcal" || /(^|_)(kcal|calories|calorie|cals|kalorien|calorias|kilocalories)(_|$)/.test(name.key)) return { unit: "kcal", from: "header" };
  const sorted = values.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  if (sorted.length === 0) return { unit: "kcal", from: "default" };
  return sorted[Math.floor(sorted.length / 2)]! > 2500 ? { unit: "kJ", from: "values" } : { unit: "kcal", from: "values" };
}
