import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { MAX_UPLOAD_BYTES } from "./import.js";

/**
 * Uploads sent in parts. A proxy in front of Dynadash may cap the size of one request
 * (Cloudflare: 100 MB), while an export archive runs to gigabytes. The browser opens an
 * upload, sends the file in parts of at most UPLOAD_PART_BYTES, each saying where it
 * starts, and then finishes it; the server appends the parts to one file on disk and
 * imports it as if it had arrived in one request. A part that failed is sent again from
 * the point the server reports, so a dropped connection costs one part, not the file.
 *
 * The parts are kept in the temporary directory of the process that received them, like
 * the exports: an upload running while that process is replaced (a deploy) has to start
 * again. Uploads nobody touched for STALE_UPLOAD_MS are removed.
 */

/** Largest part accepted: well under the 100 MB a Cloudflare tunnel lets through. */
export const UPLOAD_PART_BYTES = 32 * 1024 * 1024;
/** Uploads one user may have open at once. */
export const MAX_OPEN_UPLOADS = 3;
/** An upload with no part for this long is given up and removed. */
export const STALE_UPLOAD_MS = 6 * 60 * 60 * 1000;
export const UPLOAD_TMP_PREFIX = "dynadash-parts-";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Meta {
  userId: string;
  filename: string;
  size: number;
}

export type UploadError =
  | { code: "not_found" }
  | { code: "too_many_uploads" }
  | { code: "file_too_large" }
  | { code: "part_too_large" }
  | { code: "busy" }
  /** The part does not start where the received data ends; `received` says where to go on from. */
  | { code: "offset_mismatch"; received: number }
  | { code: "incomplete"; received: number };

export class ChunkedUploadError extends Error {
  constructor(readonly detail: UploadError) {
    super(detail.code);
  }
}

const fail = (detail: UploadError): never => {
  throw new ChunkedUploadError(detail);
};

class PartTooLarge extends Error {}

export interface ChunkedUploadOptions {
  dir?: string;
  partBytes?: number;
  maxOpen?: number;
  staleMs?: number;
  now?: () => number;
}

export function createChunkedUploads(options: ChunkedUploadOptions = {}) {
  const dir = options.dir ?? tmpdir();
  const partBytes = options.partBytes ?? UPLOAD_PART_BYTES;
  const maxOpen = options.maxOpen ?? MAX_OPEN_UPLOADS;
  const staleMs = options.staleMs ?? STALE_UPLOAD_MS;
  const now = options.now ?? Date.now;
  // One request at a time per upload, so two parts never append at once. Per process, like the parts themselves.
  const busy = new Set<string>();

  const folderOf = (id: string) => path.join(dir, `${UPLOAD_TMP_PREFIX}${id}`);
  const dataOf = (id: string) => path.join(folderOf(id), "data");

  async function readMeta(id: string): Promise<Meta | null> {
    if (!ID.test(id)) return null;
    try {
      return JSON.parse(await readFile(path.join(folderOf(id), "meta.json"), "utf8")) as Meta;
    } catch {
      return null;
    }
  }

  /** The upload, when it exists and belongs to this user. Someone else's upload is "not found", never "forbidden". */
  async function owned(userId: string, id: string): Promise<Meta> {
    const meta = await readMeta(id);
    if (!meta || meta.userId !== userId) return fail({ code: "not_found" });
    return meta;
  }

  const receivedOf = async (id: string) => (await stat(dataOf(id))).size;

  async function exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (busy.has(id)) return fail({ code: "busy" });
    busy.add(id);
    try {
      return await work();
    } finally {
      busy.delete(id);
    }
  }

  /** Upload folders in the directory with when anything in them was last written. */
  async function folders(): Promise<Array<{ id: string; newest: number }>> {
    const found: Array<{ id: string; newest: number }> = [];
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (!name.startsWith(UPLOAD_TMP_PREFIX)) continue;
      const id = name.slice(UPLOAD_TMP_PREFIX.length);
      if (!ID.test(id)) continue;
      try {
        const info = await lstat(folderOf(id));
        // lstat, so a link with such a name is never followed.
        if (!info.isDirectory()) continue;
        let newest = info.mtimeMs;
        for (const inner of await readdir(folderOf(id))) newest = Math.max(newest, (await lstat(path.join(folderOf(id), inner))).mtimeMs);
        found.push({ id, newest });
      } catch {
        // Gone in the meantime.
      }
    }
    return found;
  }

  /** Removes uploads nobody sent a part to for `staleMs`. Returns their ids. */
  async function removeStale(): Promise<string[]> {
    const removed: string[] = [];
    for (const { id, newest } of await folders()) {
      if (newest >= now() - staleMs || busy.has(id)) continue;
      await rm(folderOf(id), { recursive: true, force: true });
      removed.push(id);
    }
    return removed;
  }

  return {
    partBytes,

    async create(userId: string, filename: string, size: number): Promise<{ id: string }> {
      if (size > MAX_UPLOAD_BYTES) return fail({ code: "file_too_large" });
      await removeStale();
      let open = 0;
      for (const { id } of await folders()) if ((await readMeta(id))?.userId === userId) open++;
      if (open >= maxOpen) return fail({ code: "too_many_uploads" });
      const id = randomUUID();
      await mkdir(folderOf(id), { mode: 0o700 });
      await writeFile(dataOf(id), "");
      const meta: Meta = { userId, filename, size };
      await writeFile(path.join(folderOf(id), "meta.json"), JSON.stringify(meta));
      return { id };
    },

    async status(userId: string, id: string): Promise<{ received: number; size: number }> {
      const meta = await owned(userId, id);
      return { received: await receivedOf(id), size: meta.size };
    },

    /**
     * Appends one part. It must start where the received data ends. A part cut off midway
     * (a dropped connection) keeps what arrived: `status` says where to go on from.
     */
    async append(userId: string, id: string, offset: number, body: ReadableStream<Uint8Array>): Promise<{ received: number }> {
      const meta = await owned(userId, id);
      return exclusive(id, async () => {
        const received = await receivedOf(id);
        if (offset !== received) return fail({ code: "offset_mismatch", received });
        const limit = Math.min(partBytes, meta.size - received);
        let count = 0;
        const guard = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            count += chunk.length;
            // Refused before it is written, so the file never holds more than the part may.
            if (count > limit) done(new PartTooLarge());
            else done(null, chunk);
          },
        });
        try {
          await pipeline(Readable.fromWeb(body as NodeReadableStream<Uint8Array>), guard, createWriteStream(dataOf(id), { flags: "a" }));
        } catch (error) {
          if (error instanceof PartTooLarge) {
            await truncate(dataOf(id), received);
            return fail({ code: "part_too_large" });
          }
          throw error;
        }
        return { received: await receivedOf(id) };
      });
    },

    /**
     * Hands the complete file to `use` (which imports it), then removes the upload, whatever `use` does.
     * An upload that is not complete stays, so the missing parts can still be sent.
     */
    async finish<T>(userId: string, id: string, use: (file: { filePath: string; filename: string }) => Promise<T>): Promise<T> {
      const meta = await owned(userId, id);
      return exclusive(id, async () => {
        const received = await receivedOf(id);
        if (received !== meta.size) return fail({ code: "incomplete", received });
        try {
          return await use({ filePath: dataOf(id), filename: meta.filename });
        } finally {
          await rm(folderOf(id), { recursive: true, force: true });
        }
      });
    },

    async cancel(userId: string, id: string): Promise<void> {
      await owned(userId, id);
      await exclusive(id, () => rm(folderOf(id), { recursive: true, force: true }));
    },

    removeStale,
  };
}

export type ChunkedUploads = ReturnType<typeof createChunkedUploads>;
