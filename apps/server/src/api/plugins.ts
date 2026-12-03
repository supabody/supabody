import { Hono } from "hono";
import type { Config } from "../config.js";
import { sha256Hex } from "../crypto.js";
import { PLUGIN_KINDS, type PluginKind, buildPlugin, pluginVersion } from "../plugins/bundles.js";
import { buildZip } from "../zip.js";

/**
 * The assistant plugins for this server, ready to install: each points at this
 * server's own address. Public, because assistants' installers fetch them without
 * a session; they hold nothing private.
 */
export function pluginRoutes(config: Config) {
  const archives = new Map<string, Buffer>();
  const archive = (kind: PluginKind): Buffer => {
    let built = archives.get(kind);
    if (!built) {
      built = buildZip(buildPlugin(kind, { baseUrl: config.publicUrl }).map((file) => ({ name: file.path, data: typeof file.content === "string" ? Buffer.from(file.content) : file.content })), { compress: true });
      archives.set(kind, built);
    }
    return built;
  };
  const app = new Hono();

  // A Claude plugin marketplace with one plugin, so `/plugin marketplace add <this URL>` works for any server.
  app.get("/marketplace.json", (c) => {
    const zip = archive("claude");
    return c.json({
      name: "dynadash",
      owner: { name: "Dynadash" },
      metadata: { description: `Dynadash plugin for ${new URL(config.publicUrl).host}` },
      plugins: [
        {
          name: "dynadash",
          version: pluginVersion(),
          description: "Connect Claude to your Dynadash training and health data, with skills for training plans, weekly reviews, daily check-ins and logging.",
          source: { source: "archive", url: `${config.publicUrl}/plugins/dynadash-claude.zip`, sha256: sha256Hex(zip) },
        },
      ],
    });
  });

  app.get("/:file", (c) => {
    const kind = PLUGIN_KINDS.find((candidate) => c.req.param("file") === `dynadash-${candidate}.zip`);
    if (!kind) return c.json({ error: "not_found" }, 404);
    return new Response(new Uint8Array(archive(kind)), {
      headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="dynadash-${kind}.zip"`, "cache-control": "public, max-age=300" },
    });
  });

  return app;
}
