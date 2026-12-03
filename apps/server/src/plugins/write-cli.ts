import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HOSTED_URL, PLUGIN_KINDS, buildPlugin, pluginSourceDir } from "./bundles.js";

// Writes the plugins for the hosted service into plugins/<assistant>/ (run with `pnpm plugins:build`).
const root = path.join(pluginSourceDir(), "..");
for (const kind of PLUGIN_KINDS) {
  const dir = path.join(root, kind);
  rmSync(dir, { recursive: true, force: true });
  for (const file of buildPlugin(kind, { baseUrl: HOSTED_URL })) {
    mkdirSync(path.dirname(path.join(dir, file.path)), { recursive: true });
    writeFileSync(path.join(dir, file.path), file.content);
  }
  console.log(`Wrote plugins/${kind}`);
}
