import { createWriteStream } from "node:fs";
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { gunzipSync } from "node:zlib";
import { and, eq } from "drizzle-orm";
import yauzl from "yauzl";
import { sha256Hex } from "../crypto.js";
import type { Db } from "../db/client.js";
import { rawPayloads } from "../db/schema/index.js";
import { type ActivityFileKind, UnsupportedFileError, detectActivityFile, parseActivityFile } from "./files/index.js";
import { type IngestResult, createIngestContext, writeBatch } from "./writer.js";

/** Largest single activity file accepted (after decompression). */
export const MAX_ACTIVITY_FILE_BYTES = 64 * 1024 * 1024;
/** Largest upload accepted (an export archive can hold years of files). */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_DEPTH = 3;

export interface StoredFile {
  rawPayloadId: string;
  filename: string;
  /** False when this exact file was already imported for this user. */
  isNew: boolean;
}

export interface UploadOutcome {
  stored: StoredFile[];
  /** Files in the upload that are not activity files, with the reason. */
  ignored: Array<{ filename: string; reason: string }>;
}

/** Saves one activity file as a raw payload, unless the identical file is already there. */
async function storeActivityFile(db: Db, userId: string, kind: ActivityFileKind, filename: string, file: Buffer): Promise<StoredFile> {
  const contentHash = sha256Hex(file);
  const [inserted] = await db
    .insert(rawPayloads)
    .values({ userId, provider: "file", kind, filename, contentHash, file })
    .onConflictDoNothing()
    .returning({ id: rawPayloads.id });
  if (inserted) return { rawPayloadId: inserted.id, filename, isNew: true };
  const [existing] = await db
    .select({ id: rawPayloads.id })
    .from(rawPayloads)
    .where(and(eq(rawPayloads.userId, userId), eq(rawPayloads.provider, "file"), eq(rawPayloads.kind, kind), eq(rawPayloads.contentHash, contentHash)));
  return { rawPayloadId: existing!.id, filename, isNew: false };
}

function openZip(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, zip) => (error ? reject(error) : resolve(zip)));
  });
}

function entryStream(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => (error ? reject(error) : resolve(stream)));
  });
}

async function readHead(file: string, bytes: number): Promise<Buffer> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Takes an uploaded file on disk — an activity file, a gzipped one, or a zip
 * archive such as a Garmin data export (which nests zips) — and stores every
 * activity file inside it as a raw payload. Nothing is parsed here.
 */
export async function storeUpload(db: Db, userId: string, filename: string, filePath: string, depth = 0): Promise<UploadOutcome> {
  const outcome: UploadOutcome = { stored: [], ignored: [] };
  const size = (await stat(filePath)).size;
  const kind = detectActivityFile(filename, await readHead(filePath, 4096));

  if (kind === "zip") {
    if (depth >= MAX_ARCHIVE_DEPTH) {
      outcome.ignored.push({ filename, reason: "Archive nested too deeply" });
      return outcome;
    }
    const zip = await openZip(filePath);
    const work = await mkdtemp(path.join(tmpdir(), "supabody-zip-"));
    try {
      await new Promise<void>((resolve, reject) => {
        zip.on("error", reject);
        zip.on("end", resolve);
        zip.on("entry", (entry: yauzl.Entry) => {
          void (async () => {
            const name = entry.fileName;
            const base = path.basename(name);
            const interesting = /\.(fit|gpx|tcx|zip|gz)$/i.test(name);
            if (name.endsWith("/") || !interesting) return;
            if (entry.uncompressedSize > MAX_UPLOAD_BYTES) {
              outcome.ignored.push({ filename: name, reason: "File too large" });
              return;
            }
            const target = path.join(work, `${outcome.stored.length}-${outcome.ignored.length}-${base.replace(/[^\w.-]/g, "_")}`);
            await pipeline(await entryStream(zip, entry), createWriteStream(target));
            const inner = await storeUpload(db, userId, base, target, depth + 1);
            outcome.stored.push(...inner.stored);
            outcome.ignored.push(...inner.ignored);
            await rm(target, { force: true });
          })().then(() => zip.readEntry(), reject);
        });
        zip.readEntry();
      });
    } finally {
      zip.close();
      await rm(work, { recursive: true, force: true });
    }
    return outcome;
  }

  if (size > MAX_ACTIVITY_FILE_BYTES) {
    outcome.ignored.push({ filename, reason: "File too large" });
    return outcome;
  }
  let content = await readFile(filePath);
  let name = filename;
  let detected: ReturnType<typeof detectActivityFile> = kind;
  if (detected === "gzip") {
    try {
      content = gunzipSync(content, { maxOutputLength: MAX_ACTIVITY_FILE_BYTES });
    } catch {
      outcome.ignored.push({ filename, reason: "Could not decompress" });
      return outcome;
    }
    name = filename.replace(/\.gz$/i, "");
    detected = detectActivityFile(name, content.subarray(0, 4096));
  }
  if (detected !== "fit" && detected !== "gpx" && detected !== "tcx") {
    outcome.ignored.push({ filename, reason: "Not a FIT, GPX or TCX file" });
    return outcome;
  }
  outcome.stored.push(await storeActivityFile(db, userId, detected, name, content));
  return outcome;
}

/** Streams a request body to a temporary file, enforcing the upload size limit. */
export async function saveToTempFile(body: ReadableStream<Uint8Array>): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "supabody-upload-"));
  const filePath = path.join(dir, "upload");
  const cleanup = () => rm(dir, { recursive: true, force: true });
  let received = 0;
  const limited = Readable.fromWeb(body as NodeReadableStream<Uint8Array>).on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > MAX_UPLOAD_BYTES) limited.destroy(new UploadTooLargeError());
  });
  try {
    await pipeline(limited, createWriteStream(filePath));
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { filePath, cleanup };
}

export class UploadTooLargeError extends Error {}

export type ProcessOutcome =
  | { status: "processed"; result: IngestResult }
  | { status: "skipped" | "failed"; reason: string };

/** Parses a stored activity file and writes its workouts. Safe to run again: writes are upserts. */
export async function processFilePayload(db: Db, rawPayloadId: string): Promise<ProcessOutcome> {
  const [payload] = await db.select().from(rawPayloads).where(eq(rawPayloads.id, rawPayloadId));
  if (!payload || payload.provider !== "file" || !payload.file) return { status: "failed", reason: "No such file" };
  const finish = async (status: "processed" | "skipped" | "failed", error: string | null) => {
    await db.update(rawPayloads).set({ status, error, processedAt: new Date() }).where(eq(rawPayloads.id, rawPayloadId));
  };
  try {
    const workouts = parseActivityFile(payload.kind as ActivityFileKind, payload.file);
    const ctx = await createIngestContext(db, payload.userId, { provider: "file", rawPayloadId });
    const result = await writeBatch(ctx, { workouts });
    if (result.skippedForConsent.activity) {
      const reason = "Storing activities is switched off in your privacy settings";
      await finish("skipped", reason);
      return { status: "skipped", reason };
    }
    await finish("processed", null);
    return { status: "processed", result };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const status = error instanceof UnsupportedFileError ? "skipped" : "failed";
    await finish(status, reason);
    return { status, reason };
  }
}
