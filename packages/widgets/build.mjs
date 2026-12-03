// Builds one self-contained HTML document per widget into dist/<key>.html.
//
// A host shows a widget in a sandboxed frame with no network access, so nothing may be
// loaded: the script and the styles are written into the document itself. Each folder
// under src/widgets with a main.tsx is one widget; its name is the widget's key
// (the keys are listed in packages/shared/src/widgets.ts, and a test keeps the two equal).
import { mkdirSync, readdirSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import path from "node:path";
import { stdout } from "node:process";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(root, "src/widgets");
const out = path.join(root, "dist");

/**
 * Stated in the document as well as to the host, so the widget is closed even where a
 * host applies a looser policy: no network, no frames, no forms; only what is inline.
 */
export const CONTENT_POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

const TITLES = (key) => key.split("-").map((word, index) => (index === 0 ? word[0].toUpperCase() + word.slice(1) : word)).join(" ");

function page(key, script, styles) {
  // "</script" inside the code would end the element early.
  const safeScript = script.replaceAll("</script", "<\\/script");
  const safeStyles = styles.replaceAll("</style", "<\\/style");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${CONTENT_POLICY}">`,
    `<title>${TITLES(key)}</title>`,
    `<style>${safeStyles}</style>`,
    "</head>",
    "<body>",
    '<div id="root"></div>',
    `<script>${safeScript}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

const keys = readdirSync(source).filter((name) => existsSync(path.join(source, name, "main.tsx"))).sort();
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

for (const key of keys) {
  const result = await build({
    root,
    configFile: false,
    logLevel: "warn",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      minify: true,
      cssCodeSplit: false,
      lib: { entry: path.join(source, key, "main.tsx"), formats: ["iife"], name: "SupabodyWidget", fileName: key, cssFileName: key },
    },
  });
  const output = (Array.isArray(result) ? result : [result]).flatMap((item) => item.output);
  const script = output.filter((item) => item.type === "chunk").map((item) => item.code).join("\n");
  const styles = output.filter((item) => item.type === "asset" && item.fileName.endsWith(".css")).map((item) => String(item.source)).join("\n");
  if (!script) throw new Error(`No script was built for widget ${key}`);
  const html = page(key, script, styles);
  writeFileSync(path.join(out, `${key}.html`), html);
  stdout.write(`${key}.html  ${(Buffer.byteLength(html) / 1024).toFixed(0)} kB\n`);
}
