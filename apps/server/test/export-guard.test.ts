import { serve } from "@hono/node-server";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPORT_TMP_PREFIX, STALE_EXPORT_MS, claimExport, exportResponse, exportRunning, removeStaleExportFolders } from "../src/api/export-guard.js";
import { getNutritionDays } from "../src/read/nutrition.js";
import { startTestApp } from "./harness.js";

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const until = async (check: () => boolean) => {
  for (let tries = 0; tries < 200 && !check(); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
  return check();
};
/** A stream that never ends by itself; `cancelled` tells whether its reader gave up. */
const endless = () => {
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => controller.enqueue(new Uint8Array(1024)),
    cancel: () => void (state.cancelled = true),
  });
  return { state, stream };
};

describe("one running export per user", () => {
  it("refuses a second export while one runs, for both forms, and allows the next when it has finished", async () => {
    const user = await t.createUser("one-export@example.com");
    const other = await t.createUser("one-export-other@example.com");
    for (const [first, second] of [["/api/account/export-csv", "/api/account/export"], ["/api/account/export", "/api/account/export-csv"]] as const) {
      const running = await user.api(first);
      expect(running.status).toBe(200);
      for (const path of [first, second]) {
        const refused = await user.api(path);
        expect(refused.status).toBe(429);
        expect(refused.headers.get("retry-after")).toBe("30");
        expect(refused.headers.get("content-disposition")).toBeNull();
        expect(await refused.json()).toEqual({ error: "export_running", message: "An export of your data is already running. Wait until that download has finished, then start again." });
      }
      // Someone else is not held up.
      const theirs = await other.api(second);
      expect(theirs.status).toBe(200);
      await theirs.arrayBuffer();
      // Read to the end: the slot is free again.
      expect((await running.arrayBuffer()).byteLength).toBeGreaterThan(0);
      expect(exportRunning(user.userId)).toBe(false);
    }
    const again = await user.api("/api/account/export");
    expect(again.status).toBe(200);
    expect(((await again.json()) as { account: { email: string } }).account.email).toBe("one-export@example.com");
  });

  it("frees the slot when the reader gives up", async () => {
    const user = await t.createUser("cut-export@example.com");
    for (const path of ["/api/account/export-csv", "/api/account/export"]) {
      const response = await user.api(path);
      const reader = response.body!.getReader();
      await reader.read();
      expect(exportRunning(user.userId)).toBe(true);
      await reader.cancel();
      expect(exportRunning(user.userId)).toBe(false);
    }
  });

  it("frees the slot when the export fails, at the start or part-way", async () => {
    expect(() => exportResponse("fails-at-start", () => { throw new Error("no stream"); }, {})).toThrow("no stream");
    expect(exportRunning("fails-at-start")).toBe(false);

    let pulls = 0;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(new Uint8Array(8));
        else controller.error(new Error("database went away"));
      },
    });
    const response = exportResponse("fails-later", () => failing, {});
    expect(response.status).toBe(200);
    expect(exportRunning("fails-later")).toBe(true);
    await expect(response.arrayBuffer()).rejects.toThrow();
    expect(exportRunning("fails-later")).toBe(false);
  });

  it("gives a slot back only once", () => {
    const first = claimExport("twice")!;
    expect(claimExport("twice")).toBeNull();
    first();
    const second = claimExport("twice")!;
    // A late call for the finished export must not free the running one.
    first();
    expect(exportRunning("twice")).toBe(true);
    second();
    expect(exportRunning("twice")).toBe(false);
  });

  it("frees the slot when a client drops the connection of a real download", async () => {
    const source = endless();
    const app = new Hono().get("/", () => exportResponse("dropped", () => source.stream, { "content-type": "application/zip" }));
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const abort = new AbortController();
      const response = await fetch(url, { signal: abort.signal });
      expect(response.status).toBe(200);
      await response.body!.getReader().read();
      expect((await fetch(url)).status).toBe(429);
      abort.abort();
      expect(await until(() => !exportRunning("dropped"))).toBe(true);
      expect(source.state.cancelled).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("export folders left by a process that was killed", () => {
  it("removes only old export folders, directly in the given directory", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dynadash-guard-test-"));
    try {
      const now = Date.now();
      const old = new Date(now - STALE_EXPORT_MS - 60_000);
      const folder = (name: string, files: Record<string, Date>, modified: Date) => {
        mkdirSync(path.join(dir, name, "deeper"), { recursive: true });
        for (const [file, at] of Object.entries(files)) {
          writeFileSync(path.join(dir, name, file), "rows");
          utimesSync(path.join(dir, name, file), at, at);
        }
        utimesSync(path.join(dir, name, "deeper"), modified, modified);
        utimesSync(path.join(dir, name), modified, modified);
      };
      folder(`${EXPORT_TMP_PREFIX}old`, { "samples.rows": old }, old);
      folder(`${EXPORT_TMP_PREFIX}old-empty`, {}, old);
      folder(`${EXPORT_TMP_PREFIX}running`, { "samples.rows": new Date(now) }, new Date(now));
      // The folder itself is old, but a file in it was written a moment ago: an export is at work.
      folder(`${EXPORT_TMP_PREFIX}long-running`, { "samples.rows": new Date(now - 1000) }, old);
      folder("something-else", { "samples.rows": old }, old);
      folder(`not-${EXPORT_TMP_PREFIX}ours`, {}, old);
      folder("kept", { "precious.txt": old }, old);
      writeFileSync(path.join(dir, `${EXPORT_TMP_PREFIX}a-file`), "not a folder");
      utimesSync(path.join(dir, `${EXPORT_TMP_PREFIX}a-file`), old, old);
      // A link named like an export folder is not followed.
      symlinkSync(path.join(dir, "kept"), path.join(dir, `${EXPORT_TMP_PREFIX}link`));
      // An old export folder one level down is not looked for.
      mkdirSync(path.join(dir, "kept", `${EXPORT_TMP_PREFIX}nested`));
      utimesSync(path.join(dir, "kept", `${EXPORT_TMP_PREFIX}nested`), old, old);

      const removed = await removeStaleExportFolders({ dir, now: () => now });
      expect(removed.sort()).toEqual([`${EXPORT_TMP_PREFIX}old`, `${EXPORT_TMP_PREFIX}old-empty`]);
      const there = (name: string) => existsSync(path.join(dir, name));
      expect(there(`${EXPORT_TMP_PREFIX}old`)).toBe(false);
      expect(there(`${EXPORT_TMP_PREFIX}old-empty`)).toBe(false);
      for (const name of [`${EXPORT_TMP_PREFIX}running`, `${EXPORT_TMP_PREFIX}long-running`, "something-else", `not-${EXPORT_TMP_PREFIX}ours`, `${EXPORT_TMP_PREFIX}a-file`, `${EXPORT_TMP_PREFIX}link`, "kept/precious.txt", `kept/${EXPORT_TMP_PREFIX}nested`]) {
        expect(there(name), name).toBe(true);
      }
      // A day later the remaining export folders are old too.
      expect((await removeStaleExportFolders({ dir, now: () => now + STALE_EXPORT_MS + 1 })).sort()).toEqual([`${EXPORT_TMP_PREFIX}long-running`, `${EXPORT_TMP_PREFIX}running`]);
      expect(there("kept/precious.txt")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does nothing when the directory does not exist", async () => {
    expect(await removeStaleExportFolders({ dir: path.join(tmpdir(), "dynadash-guard-test-missing") })).toEqual([]);
  });
});

describe("date columns from the database", () => {
  it("arrive as text, also from raw SQL, and nutrition days are keyed by them", async () => {
    const raw = await t.db.execute(sql`select '2026-11-30'::date as date, null::date as none`);
    expect(raw.rows[0]).toEqual({ date: "2026-11-30", none: null });

    const user = await t.createUser("date-text@example.com", ["nutrition", "assistant_access"]);
    const { call } = await t.connectAssistant(user.api);
    await call("log_meal", { at: "2026-11-30T23:30", items: [{ name: "Late soup", energyKcal: 300, proteinG: 10, carbsG: 40, fatG: 8 }] });
    await call("log_water", { volumeMl: 500, at: "2026-12-01T00:15" });
    const days = await getNutritionDays(t.db, user.userId, "2026-11-01", "2026-12-31");
    expect(days.map((day) => [day.date, day.meals, day.waterMl])).toEqual([["2026-11-30", 1, null], ["2026-12-01", 0, 500]]);
  });
});
