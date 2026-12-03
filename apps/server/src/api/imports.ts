import { and, desc, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { rawPayloads } from "../db/schema/index.js";
import { ChunkedUploadError, type ChunkedUploads, createChunkedUploads } from "../ingest/chunked-upload.js";
import { MAX_UPLOAD_BYTES, UploadTooLargeError, saveToTempFile, storeUpload } from "../ingest/import.js";
import type { Jobs } from "../jobs/index.js";
import { type AppEnv, parseBody } from "./context.js";

const newUploadSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  size: z.number().int().min(0).max(MAX_UPLOAD_BYTES),
});

/** How each refusal of the part store reaches the browser. */
function uploadErrorResponse(c: Context, error: ChunkedUploadError): Response {
  const detail = error.detail;
  switch (detail.code) {
    case "not_found":
      return c.json({ error: "upload_not_found" }, 404);
    case "too_many_uploads":
      return c.json({ error: "too_many_uploads", message: "Several uploads are already running. Wait until they have finished, then try again." }, 429);
    case "file_too_large":
      return c.json({ error: "file_too_large" }, 413);
    case "part_too_large":
      return c.json({ error: "part_too_large" }, 413);
    case "busy":
      return c.json({ error: "upload_busy" }, 409);
    case "offset_mismatch":
      return c.json({ error: "offset_mismatch", received: detail.received }, 409);
    case "incomplete":
      return c.json({ error: "upload_incomplete", received: detail.received }, 409);
  }
}

/** File import: the one way users add activity data from the app, since it carries device-recorded data unchanged. */
export function importRoutes(db: Db, jobs: Jobs, uploads: ChunkedUploads = createChunkedUploads()) {
  /** Stores what a saved upload holds and queues each new activity file for reading. */
  const importFile = async (userId: string, filename: string, filePath: string) => {
    const outcome = await storeUpload(db, userId, filename, filePath);
    for (const file of outcome.stored) {
      if (file.isNew) await jobs.enqueue("ingest-file", { rawPayloadId: file.rawPayloadId });
    }
    return {
      accepted: outcome.stored.filter((file) => file.isNew).length,
      alreadyImported: outcome.stored.filter((file) => !file.isNew).length,
      ignored: outcome.ignored,
    };
  };
  const handled = async (c: Context<AppEnv>, work: () => Promise<Response>): Promise<Response> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ChunkedUploadError) return uploadErrorResponse(c, error);
      throw error;
    }
  };

  return new Hono<AppEnv>()
    .get("/", async (c) => {
      const rows = await db
        .select({
          id: rawPayloads.id, filename: rawPayloads.filename, kind: rawPayloads.kind, status: rawPayloads.status,
          error: rawPayloads.error, receivedAt: rawPayloads.receivedAt, processedAt: rawPayloads.processedAt,
        })
        .from(rawPayloads)
        .where(and(eq(rawPayloads.userId, c.get("user").id), eq(rawPayloads.provider, "file")))
        .orderBy(desc(rawPayloads.receivedAt))
        .limit(100);
      return c.json({ imports: rows });
    })
    // A file in one request, which suits scripts and files that fit through any proxy.
    // The file is the raw request body, so large archives stream to disk instead of memory.
    .put("/", async (c) => {
      const filename = (c.req.query("filename") ?? "").slice(0, 255);
      const body = c.req.raw.body;
      if (!filename || !body) return c.json({ error: "missing_file" }, 400);
      let saved;
      try {
        saved = await saveToTempFile(body);
      } catch (error) {
        if (error instanceof UploadTooLargeError) return c.json({ error: "file_too_large" }, 413);
        throw error;
      }
      try {
        return c.json(await importFile(c.get("user").id, filename, saved.filePath));
      } catch {
        return c.json({ error: "unreadable_file" }, 400);
      } finally {
        await saved.cleanup();
      }
    })
    // A file in parts (ingest/chunked-upload.ts): what the app uses, so no part meets a proxy's size cap.
    .post("/uploads", async (c) => {
      const body = await parseBody(c, newUploadSchema);
      if (!body.ok) return body.response;
      return handled(c, async () => {
        const { id } = await uploads.create(c.get("user").id, body.data.filename, body.data.size);
        return c.json({ id, partBytes: uploads.partBytes }, 201);
      });
    })
    .get("/uploads/:id", (c) => handled(c, async () => c.json(await uploads.status(c.get("user").id, c.req.param("id")))))
    .put("/uploads/:id", (c) =>
      handled(c, async () => {
        const offset = Number(c.req.query("offset"));
        const body = c.req.raw.body;
        if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "invalid_offset" }, 400);
        if (!body) return c.json({ error: "missing_part" }, 400);
        return c.json(await uploads.append(c.get("user").id, c.req.param("id"), offset, body));
      }),
    )
    .post("/uploads/:id/finish", (c) =>
      handled(c, async () => {
        const userId = c.get("user").id;
        let unreadable = false;
        const result = await uploads.finish(userId, c.req.param("id"), async ({ filePath, filename }) => {
          try {
            return await importFile(userId, filename, filePath);
          } catch {
            unreadable = true;
            return null;
          }
        });
        return unreadable || !result ? c.json({ error: "unreadable_file" }, 400) : c.json(result);
      }),
    )
    .delete("/uploads/:id", (c) =>
      handled(c, async () => {
        await uploads.cancel(c.get("user").id, c.req.param("id"));
        return c.json({ ok: true });
      }),
    );
}
