import { HEADLINE_KEYS, OTHER_NUTRIENTS } from "@supabody/shared";
import { Hono } from "hono";
import { type FileHandle, mkdtemp, open, rm } from "node:fs/promises";
import path from "node:path";
import type { Db } from "../db/client.js";
import { STREAM_CHANNELS } from "../ingest/streams.js";
import { ZipWriter } from "../zip-stream.js";
import type { AppEnv } from "./context.js";
import { TABLES, type WrittenFile, buildReadme, snake } from "./export-csv-files.js";
import { EXPORT_TMP_PREFIX, exportResponse, exportTmpDir } from "./export-guard.js";
import { exportStream } from "./export.js";

/**
 * The account export as a zip of CSV files with a README. It is made from the JSON
 * export (export.ts), read section by section as it streams, so both forms always hold
 * the same data and a section added there needs nothing here.
 *
 * Nothing large is held in memory: rows go to a file in a temporary folder per table,
 * and a table is moved into the archive whenever it is complete or has reached
 * PART_ROWS lines or PART_BYTES bytes. The temporary folder is removed when the download
 * ends or is cut off; what a killed process leaves is removed at the next start (export-guard.ts).
 */

/** Lines per CSV file before a new part starts. Under the row limit of spreadsheet programs. */
export const PART_ROWS = 500_000;
/**
 * Bytes of rows per CSV file before a new part starts. One file in the archive must stay
 * under 4 GiB (zip-stream.ts refuses a larger one, and by then the download has begun), and
 * lines alone do not bound that: a line may hold long text or JSON. A part ends with the
 * line that reaches this size, so it is larger by at most that one line and the header.
 */
export const PART_BYTES = 1024 ** 3;
export interface PartLimits {
  rows: number;
  bytes: number;
}
const WRITE_BYTES = 256 * 1024;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonRecord = { [key: string]: Json };
const isRecord = (value: Json | undefined): value is JsonRecord => typeof value === "object" && value !== null && !Array.isArray(value);

export type Section = { key: string; value: Json } | { key: string; row: Json } | { key: string; end: true };

/**
 * Reads one big JSON object as it streams and hands out its top-level entries: a value
 * that is a list comes one element at a time (`row`, then `end`), anything else whole
 * (`value`). Only one element is ever parsed at a time.
 */
export async function* jsonSections(source: AsyncIterable<Uint8Array>): AsyncGenerator<Section> {
  const decoder = new TextDecoder();
  let text = "";
  let at = 0;
  /** Where the piece being read starts in `text`; -1 between pieces. */
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let mode: "key" | "colon" | "value" | "list" = "key";
  let key = "";
  for await (const chunk of source) {
    text += decoder.decode(chunk, { stream: true });
    for (; at < text.length; at++) {
      const char = text[at]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') {
          inString = false;
          if (mode === "key" && depth === 1) {
            key = JSON.parse(text.slice(start, at + 1)) as string;
            start = -1;
            mode = "colon";
          }
        }
        continue;
      }
      if (char === " " || char === "\n" || char === "\r" || char === "\t") continue;
      if (depth === 0) {
        if (char === "{") depth = 1;
        continue;
      }
      if (mode === "colon") {
        if (char === ":") mode = "value";
        continue;
      }
      if (mode === "key") {
        if (char === '"') {
          inString = true;
          start = at;
        } else if (char === "}") depth = 0;
        continue;
      }
      if (mode === "value" && start === -1 && char === "[") {
        mode = "list";
        depth = 2;
        continue;
      }
      // Inside a value (depth 1 = its outermost level) or a list (depth 2 = between elements).
      const base = mode === "list" ? 2 : 1;
      if (depth === base && (char === "," || char === "]" || char === "}")) {
        if (start !== -1) {
          const piece = JSON.parse(text.slice(start, at)) as Json;
          yield mode === "list" ? { key, row: piece } : { key, value: piece };
          start = -1;
        }
        if (mode === "list" && char === "]") {
          yield { key, end: true };
          depth = 1;
          mode = "value";
          // The comma or brace after the list closes this (now empty) value.
        } else if (mode === "list") continue;
        else {
          mode = "key";
          if (char === "}") depth = 0;
        }
        continue;
      }
      if (start === -1) start = at;
      if (char === '"') inString = true;
      else if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") depth--;
    }
    // Keep only the piece that is still open.
    if (start === -1) {
      text = "";
      at = 0;
    } else if (start > 0) {
      text = text.slice(start);
      at -= start;
      start = 0;
    }
  }
}

/** One CSV cell. Text that a spreadsheet would run as a formula gets an apostrophe in front; numbers stay numbers. */
export function csvCell(value: Json | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return String(value);
  let text = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text) && !/^[+-]?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) || text !== text.trim() ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Adds empty cells to lines that were written before a column appeared, so every line is
 * as wide as the header. Works on bytes, piece by piece: the three characters that matter
 * (quote, comma, line feed) are never part of a longer UTF-8 character.
 */
export function csvPadder(width: number): (piece: Buffer) => Buffer {
  let cells = 1;
  let quoted = false;
  return (piece) => {
    const out: Buffer[] = [];
    let from = 0;
    for (let at = 0; at < piece.length; at++) {
      const byte = piece[at];
      if (byte === 0x22) quoted = !quoted;
      else if (!quoted && byte === 0x2c) cells++;
      else if (!quoted && byte === 0x0a) {
        if (cells < width) {
          out.push(piece.subarray(from, at), Buffer.from(",".repeat(width - cells)));
          from = at;
        }
        cells = 1;
      }
    }
    out.push(piece.subarray(from));
    return Buffer.concat(out);
  };
}

export const padCsvLines = (text: string, width: number): string => csvPadder(width)(Buffer.from(text)).toString();

/** The rows of one CSV file on their way into the archive, kept on disk. */
class Table {
  readonly columns: string[] = [];
  private readonly places = new Map<string, number>();
  private handle: FileHandle | null = null;
  private pending: string[] = [];
  private pendingBytes = 0;
  rows = 0;
  /** Bytes the rows of this part take in the finished file, the commas that pad earlier lines included. */
  private bytes = 0;
  private part = 0;
  /** True when a column appeared after lines of this part were written. */
  private uneven = false;

  constructor(private readonly dir: string, readonly name: string, private readonly limits: PartLimits, columns: readonly string[] = []) {
    for (const column of columns) this.place(column);
  }

  private place(column: string): number {
    let index = this.places.get(column);
    if (index === undefined) {
      index = this.columns.length;
      this.columns.push(column);
      this.places.set(column, index);
      if (this.rows > 0) {
        this.uneven = true;
        // Every line written so far gets one more comma when the part is put together.
        this.bytes += this.rows;
      }
    }
    return index;
  }

  /** True when the part has reached its size and belongs in the archive now. */
  get full(): boolean {
    return this.rows >= this.limits.rows || this.bytes >= this.limits.bytes;
  }

  async add(record: Record<string, Json | undefined>): Promise<void> {
    const cells: string[] = new Array<string>(this.columns.length).fill("");
    for (const [column, value] of Object.entries(record)) cells[this.place(column)] = csvCell(value);
    for (let index = 0; index < this.columns.length; index++) cells[index] ??= "";
    const line = `${cells.join(",")}\n`;
    this.pending.push(line);
    const size = Buffer.byteLength(line);
    this.pendingBytes += size;
    this.bytes += size;
    this.rows++;
    if (this.pendingBytes >= WRITE_BYTES) await this.write();
  }

  private async write(): Promise<void> {
    if (this.pending.length === 0) return;
    this.handle ??= await open(path.join(this.dir, `${this.name}.rows`), "w+");
    await this.handle.appendFile(this.pending.join(""));
    this.pending = [];
    this.pendingBytes = 0;
  }

  /** Moves what has been collected into the archive as one file, and starts the next part empty. */
  async *flush(zip: ZipWriter, written: WrittenFile[]): AsyncGenerator<Buffer> {
    if (this.rows === 0) return;
    await this.write();
    const handle = this.handle!;
    const { columns, uneven } = this;
    const name = this.part === 0 ? `${this.name}.csv` : `${this.name}-${this.part + 1}.csv`;
    async function* content(): AsyncGenerator<Buffer> {
      // The byte-order mark makes spreadsheet programs read the file as UTF-8.
      yield Buffer.from(`\ufeff${columns.map(csvCell).join(",")}\n`);
      const pad = uneven ? csvPadder(columns.length) : null;
      const buffer = Buffer.alloc(WRITE_BYTES);
      for (let position = 0; ; ) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        // A copy either way: the buffer is filled again while the archive still holds this piece.
        yield pad ? pad(buffer.subarray(0, bytesRead)) : Buffer.from(buffer.subarray(0, bytesRead));
      }
    }
    yield* zip.entry(name, content());
    written.push({ name, table: this.name, rows: this.rows, columns: [...columns] });
    await handle.truncate(0);
    await handle.close();
    this.handle = null;
    this.rows = 0;
    this.bytes = 0;
    this.uneven = false;
    this.part++;
  }

  async close(): Promise<void> {
    await this.handle?.close();
    this.handle = null;
  }
}

const NUTRIENT_COLUMNS = HEADLINE_KEYS.map(snake);
const OTHER_COLUMNS = new Map<string, string>(OTHER_NUTRIENTS.map((nutrient) => [nutrient.code, `${nutrient.code}_${nutrient.unit === "µg" ? "ug" : nutrient.unit}`]));
/** food_diary.csv: the header names are the ones the diary import reads (packages/shared/src/diary-import.ts), so the file comes back in unchanged. */
const DIARY_COLUMNS = [
  "meal_id", "date", "time", "utc_offset_seconds", "time_zone", "meal_type", "meal_name", "note", "totals_only", "item_name", "quantity", "unit", ...NUTRIENT_COLUMNS, ...NUTRIENT_COLUMNS.map((column) => `${column}_source`),
  "food_source", "food_id", "barcode",
];

function diaryRows(meal: JsonRecord): Array<Record<string, Json | undefined>> {
  if (meal.deletedAt || typeof meal.startAt !== "string" || !Array.isArray(meal.items)) return [];
  const offset = typeof meal.utcOffsetSeconds === "number" ? meal.utcOffsetSeconds : 0;
  const local = new Date(Date.parse(meal.startAt) + offset * 1000).toISOString();
  return meal.items.filter(isRecord).map((item) => {
    const sources = isRecord(item.nutrientSources) ? item.nutrientSources : {};
    const other = isRecord(item.otherNutrients) ? item.otherNutrients : {};
    return {
      meal_id: meal.id, date: local.slice(0, 10), time: local.slice(11, 19), utc_offset_seconds: offset, time_zone: meal.timeZone, meal_type: meal.mealType, meal_name: meal.name, note: meal.note,
      totals_only: meal.itemised === false, item_name: item.name, quantity: item.quantity, unit: item.unit,
      ...Object.fromEntries(HEADLINE_KEYS.flatMap((key) => [[snake(key), item[key]], [`${snake(key)}_source`, sources[key]]])),
      food_source: item.foodSource, food_id: item.foodId, barcode: item.barcode,
      ...Object.fromEntries(Object.entries(other).map(([code, amount]) => [OTHER_COLUMNS.get(code) ?? `other_${code}`, amount])),
    };
  });
}

async function* archive(db: Db, userId: string, limits: PartLimits): AsyncGenerator<Buffer> {
  const dir = await mkdtemp(path.join(exportTmpDir(), EXPORT_TMP_PREFIX));
  const tables = new Map<string, Table>();
  try {
    const zip = new ZipWriter();
    const written: WrittenFile[] = [];
    let exportedAt = new Date().toISOString();
    const table = (name: string, columns: readonly string[] = []) => {
      let found = tables.get(name);
      if (!found) tables.set(name, (found = new Table(dir, name, limits, columns)));
      return found;
    };
    /** Files that hold parts of the rows of a section, so they are finished together with it. */
    const dependants = new Map<string, Set<string>>();
    const counters = new Map<string, number>();

    async function* addRow(name: string, section: string, row: JsonRecord, lead: Record<string, Json> = {}): AsyncGenerator<Buffer> {
      const spec = TABLES[name];
      const target = table(name);
      if (name !== section) dependants.set(section, (dependants.get(section) ?? new Set()).add(name));
      const number = (counters.get(name) ?? 0) + 1;
      counters.set(name, number);
      const ref = typeof row.id === "string" || typeof row.id === "number" ? row.id : typeof lead.position === "number" ? `${Object.values(lead)[0]}/${lead.position}` : number;
      const cells: Record<string, Json | undefined> = { ...lead };
      for (const [key, value] of Object.entries(row)) {
        const column = snake(key);
        if (Array.isArray(value)) {
          const child = spec?.children?.[key] ?? (value.some(isRecord) ? { file: `${name}_${column}`, parent: `${name}_id` } : null);
          if (!child) {
            cells[column] = value;
            continue;
          }
          for (const [position, element] of value.entries()) yield* addRow(child.file, section, isRecord(element) ? element : { [("value" in child && child.value) || "value"]: element }, { [child.parent]: ref, position });
        } else if (isRecord(value) && name === "workouts" && key === "streams") {
          const streams = table("workout_streams", ["workout_id", "sample", ...STREAM_CHANNELS]);
          dependants.set(section, (dependants.get(section) ?? new Set()).add("workout_streams"));
          const channels = Object.entries(value).filter((entry): entry is [string, Json[]] => Array.isArray(entry[1]));
          const length = Math.max(0, ...channels.map(([, values]) => values.length));
          for (let sample = 0; sample < length; sample++) {
            await streams.add({ workout_id: ref, sample, ...Object.fromEntries(channels.map(([channel, values]) => [snake(channel), values[sample]])) });
            if (streams.full) yield* streams.flush(zip, written);
          }
        } else if (isRecord(value) && spec?.spread && key in spec.spread) {
          // "nutrients" holds the figures themselves, so its columns are named like the figures elsewhere.
          const prefix = key === "nutrients" ? "" : `${column}_`;
          for (const entry of spec.spread[key]!) cells[`${prefix}${snake(entry)}`] ??= null;
          for (const [entry, inner] of Object.entries(value)) cells[`${prefix}${snake(entry)}`] = inner;
        } else cells[column] = value;
      }
      await target.add(cells);
      if (target.full) yield* target.flush(zip, written);
    }

    for await (const part of jsonSections(exportStream(db, userId))) {
      const name = snake(part.key);
      if ("row" in part) {
        const row = isRecord(part.row) ? part.row : { value: part.row };
        yield* addRow(name, name, row);
        if (name === "meals") {
          const diary = table("food_diary", DIARY_COLUMNS);
          dependants.set(name, (dependants.get(name) ?? new Set()).add("food_diary"));
          for (const line of diaryRows(row)) await diary.add(line);
          if (diary.full) yield* diary.flush(zip, written);
        }
      } else if ("end" in part) {
        for (const file of [name, ...(dependants.get(name) ?? [])]) {
          const done = tables.get(file);
          if (done) yield* done.flush(zip, written);
        }
      } else if (isRecord(part.value)) {
        yield* addRow(name, name, part.value);
        for (const file of [name, ...(dependants.get(name) ?? [])]) yield* tables.get(file)!.flush(zip, written);
      } else if (part.value !== null) {
        if (part.key === "exportedAt" && typeof part.value === "string") exportedAt = part.value;
        await table("export_info", ["key", "value"]).add({ key: part.key, value: part.value });
      }
    }
    yield* table("export_info", ["key", "value"]).flush(zip, written);
    const order = (file: WrittenFile) => (file.table === "export_info" ? 0 : 1);
    yield* zip.entry("README.txt", [Buffer.from(buildReadme({ exportedAt, files: [...written].sort((a, b) => order(a) - order(b)), partRows: limits.rows, partBytes: limits.bytes }))]);
    yield* zip.end();
  } finally {
    for (const open of tables.values()) await open.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

/** The whole export as a zip of CSV files, produced as it is read. */
export function exportCsvStream(db: Db, userId: string, options: { partRows?: number; partBytes?: number } = {}): ReadableStream<Uint8Array> {
  const parts = archive(db, userId, { rows: options.partRows ?? PART_ROWS, bytes: options.partBytes ?? PART_BYTES });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await parts.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        console.error("[export] csv export failed", error);
        controller.error(error);
      }
    },
    // The download was cut off: stop reading and remove the temporary files.
    async cancel() {
      await parts.return(undefined);
    },
  });
}

export function exportCsvRoutes(db: Db) {
  return new Hono<AppEnv>().get("/", (c) => {
    const userId = c.get("user").id;
    return exportResponse(userId, () => exportCsvStream(db, userId), { "content-type": "application/zip", "content-disposition": 'attachment; filename="supabody-export.zip"', "cache-control": "no-store" });
  });
}
