import { lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Two things that keep the exports (export.ts, export-csv.ts) from piling up work:
 * one running export per user, and removal of the temporary folders a crashed process
 * left behind. The count of running exports is kept in memory per process, like the
 * rate limits (rate-limit.ts).
 */

/** The CSV export keeps its rows in a folder with this prefix, inside exportTmpDir(). */
export const EXPORT_TMP_PREFIX = "dynadash-export-";
export const exportTmpDir = (): string => tmpdir();

/** A folder untouched for this long belongs to no running export: none takes anywhere near a day. */
export const STALE_EXPORT_MS = 24 * 60 * 60 * 1000;

const running = new Set<string>();

/** Takes the user's export slot. Returns the function that gives it back, or null when an export of this user is running. */
export function claimExport(userId: string): (() => void) | null {
  if (running.has(userId)) return null;
  running.add(userId);
  let released = false;
  return () => {
    // Only once: a late second call must not free the slot of the user's next export.
    if (!released) running.delete(userId);
    released = true;
  };
}

export const exportRunning = (userId: string): boolean => running.has(userId);

/** Passes a stream on unchanged and calls `done` once when it ends, fails or is cancelled by the reader. */
export function whenStreamEnds(source: ReadableStream<Uint8Array>, done: () => void): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          done();
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        done();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        done();
      }
    },
  });
}

/**
 * The response for an export download: the stream `start` makes, or 429 while another
 * export of the same user (JSON or CSV) is still running. The slot is given back when
 * the download finishes, fails or is cut off by the client.
 */
export function exportResponse(userId: string, start: () => ReadableStream<Uint8Array>, headers: Record<string, string>): Response {
  const release = claimExport(userId);
  if (!release) {
    return Response.json(
      { error: "export_running", message: "An export of your data is already running. Wait until that download has finished, then start again." },
      { status: 429, headers: { "retry-after": "30", "cache-control": "no-store" } },
    );
  }
  try {
    return new Response(whenStreamEnds(start(), release), { headers });
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Removes export folders that a process which crashed or was killed left in the temporary
 * directory. Called when the server starts. Only real folders named like an export folder,
 * directly in that directory, and only when nothing in them was written for `olderThanMs`:
 * another instance on the same machine may be writing an export right now.
 */
export async function removeStaleExportFolders(options: { dir?: string; olderThanMs?: number; now?: () => number } = {}): Promise<string[]> {
  const dir = options.dir ?? exportTmpDir();
  const before = (options.now ?? Date.now)() - (options.olderThanMs ?? STALE_EXPORT_MS);
  const removed: string[] = [];
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(EXPORT_TMP_PREFIX)) continue;
    const folder = path.join(dir, name);
    try {
      const info = await lstat(folder);
      // lstat, so a link with such a name is never followed.
      if (!info.isDirectory()) continue;
      let newest = info.mtimeMs;
      for (const inner of await readdir(folder)) newest = Math.max(newest, (await lstat(path.join(folder, inner))).mtimeMs);
      if (newest >= before) continue;
      await rm(folder, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Gone in the meantime, or not ours to read: leave it.
    }
  }
  return removed;
}
