import { mkdtemp, readdir, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChunkedUploadError, UPLOAD_TMP_PREFIX, createChunkedUploads } from "./chunked-upload.js";

const body = (...pieces: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
      controller.close();
    },
  });
const code = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ChunkedUploadError) return error.detail;
    throw error;
  }
  return null;
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "chunked-test-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("chunked uploads", () => {
  it("joins parts in order and hands the whole file over once", async () => {
    const uploads = createChunkedUploads({ dir, partBytes: 4 });
    const { id } = await uploads.create("u1", "a.txt", 10);
    await uploads.append("u1", id, 0, body("ab", "cd"));
    await uploads.append("u1", id, 4, body("efgh"));
    expect(await uploads.status("u1", id)).toEqual({ received: 8, size: 10 });
    await uploads.append("u1", id, 8, body("ij"));
    const content = await uploads.finish("u1", id, async ({ filePath, filename }) => `${filename}:${await readFile(filePath, "utf8")}`);
    expect(content).toBe("a.txt:abcdefghij");
    expect(await readdir(dir)).toEqual([]);
  });

  it("refuses a part larger than allowed without writing any of it", async () => {
    const uploads = createChunkedUploads({ dir, partBytes: 4 });
    const { id } = await uploads.create("u1", "a.txt", 10);
    expect(await code(uploads.append("u1", id, 0, body("abc", "de")))).toEqual({ code: "part_too_large" });
    expect(await uploads.status("u1", id)).toEqual({ received: 0, size: 10 });
  });

  it("refuses a second request on the same upload while one runs", async () => {
    const uploads = createChunkedUploads({ dir, partBytes: 4 });
    const { id } = await uploads.create("u1", "a.txt", 8);
    let release!: () => void;
    const slow = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("ab"));
        release = () => controller.close();
      },
    });
    const first = uploads.append("u1", id, 0, slow);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await code(uploads.append("u1", id, 0, body("ab")))).toEqual({ code: "busy" });
    release();
    expect(await first).toEqual({ received: 2 });
  });

  it("removes uploads nobody touched for a while, and only those", async () => {
    let now = Date.now();
    const uploads = createChunkedUploads({ dir, staleMs: 60_000, now: () => now });
    const { id: old } = await uploads.create("u1", "old", 1);
    const folder = path.join(dir, `${UPLOAD_TMP_PREFIX}${old}`);
    const past = new Date(now - 120_000);
    for (const name of [...(await readdir(folder)), ""]) await utimes(path.join(folder, name), past, past);
    const { id: fresh } = await uploads.create("u1", "fresh", 1);
    // Creating "fresh" already cleared the old one.
    expect(await code(uploads.status("u1", old))).toEqual({ code: "not_found" });
    now += 30_000;
    expect(await uploads.removeStale()).toEqual([]);
    expect(await uploads.status("u1", fresh)).toEqual({ received: 0, size: 1 });
  });
});
