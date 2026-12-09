import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readSkillFiles } from "./skills.js";

/**
 * Builds the assistant plugins (Claude, ChatGPT, Gemini) from the one source in
 * plugins/src. Each plugin is the connection to a Supabody server plus the same
 * skills. Every server serves the plugins pointing at itself, so hosted and
 * self-hosted users install the same way; the copies committed under plugins/
 * are this output for the hosted address.
 */
export type PluginKind = "claude" | "chatgpt" | "gemini";
export const PLUGIN_KINDS: readonly PluginKind[] = ["claude", "chatgpt", "gemini"];
export const HOSTED_URL = "https://supabody.com";

export interface PluginFile {
  path: string;
  content: string | Buffer;
}

interface Listing {
  name: string;
  displayName: string;
  version: string;
  shortDescription: string;
  /** At most 30 characters: ChatGPT's listing cuts longer ones. */
  tagline: string;
  privacyPolicy: string;
  terms: string;
  support: string;
  brandColor: string;
  description: string;
  developer: string;
  homepage: string;
  license: string;
  keywords: string[];
  prompts: string[];
}

/** Finds plugins/src from source (apps/server/src/plugins), from the bundle (apps/server/dist) and in the image (/app/dist). */
export function pluginSourceDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, "../../../../plugins/src"), path.join(here, "../../../plugins/src"), path.join(here, "../plugins")]) {
    if (existsSync(path.join(candidate, "plugin.json"))) return candidate;
  }
  throw new Error("Could not find the plugin sources (plugins/src)");
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export function buildPlugin(kind: PluginKind, options: { baseUrl: string; sourceDir?: string }): PluginFile[] {
  const source = options.sourceDir ?? pluginSourceDir();
  const read = (...parts: string[]) => readFileSync(path.join(source, ...parts), "utf8");
  const listing = JSON.parse(read("plugin.json")) as Listing;
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const mcpUrl = `${baseUrl}/mcp`;
  const coach = read("coach.md").trim();
  const hosted = baseUrl === HOSTED_URL;
  // On a self-hosted server the plugin says which server it talks to, so two installs can be told apart.
  const description = hosted ? listing.description : `${listing.description} Connects to ${baseUrl}.`;

  // The listing's policy and support pages are the hosted service's own; a self-hosted server has none to point at.
  const pages = hosted ? { privacy: listing.privacyPolicy, terms: listing.terms, support: listing.support } : undefined;
  const icons: PluginFile[] = ["icon.png", "icon.svg"].map((file) => ({ path: `assets/${file}`, content: readFileSync(path.join(source, "assets", file)) }));

  // Every file of every skill: SKILL.md and the references it points to.
  const skills: PluginFile[] = [...readSkillFiles(source)].map(([file, content]) => ({ path: `skills/${file}`, content }));

  if (kind === "claude") {
    return [
      {
        path: ".claude-plugin/plugin.json",
        content: json({
          name: listing.name,
          displayName: listing.displayName,
          version: listing.version,
          description,
          author: { name: listing.developer, url: listing.homepage },
          homepage: listing.homepage,
          license: listing.license,
          keywords: listing.keywords,
          ...(pages ? { privacyPolicyUrl: pages.privacy } : {}),
          icon: "./assets/icon.png",
        }),
      },
      { path: ".mcp.json", content: json({ mcpServers: { [listing.name]: { type: "http", url: mcpUrl } } }) },
      ...icons,
      ...skills,
    ];
  }

  if (kind === "chatgpt") {
    return [
      {
        path: ".codex-plugin/plugin.json",
        content: json({
          name: listing.name,
          version: listing.version,
          description,
          author: { name: listing.developer, url: listing.homepage },
          homepage: listing.homepage,
          license: listing.license,
          keywords: listing.keywords,
          skills: "./skills/",
          mcpServers: "./.mcp.json",
          interface: {
            displayName: listing.displayName,
            shortDescription: listing.tagline,
            longDescription: description,
            developerName: listing.developer,
            category: "Health & Fitness",
            capabilities: ["Read", "Write"],
            websiteURL: listing.homepage,
            ...(pages ? { privacyPolicyURL: pages.privacy, termsOfServiceURL: pages.terms, supportURL: pages.support } : {}),
            defaultPrompt: listing.prompts,
            brandColor: listing.brandColor,
            composerIcon: "./assets/icon.svg",
            logo: "./assets/icon.png",
          },
        }),
      },
      { path: ".mcp.json", content: json({ mcpServers: { [listing.name]: { type: "http", url: mcpUrl } } }) },
      ...icons,
      ...skills,
    ];
  }

  return [
    {
      path: "gemini-extension.json",
      content: json({
        name: listing.name,
        version: listing.version,
        description,
        // httpUrl selects the Streamable HTTP transport; sign-in is discovered from the server.
        mcpServers: { [listing.name]: { httpUrl: mcpUrl } },
        contextFileName: "GEMINI.md",
      }),
    },
    { path: "GEMINI.md", content: `${coach}\n\n## Signing in\n\nIf the Supabody tools report that sign-in is needed, tell the user to run \`/mcp auth ${listing.name}\` and sign in to Supabody in the browser window that opens.\n` },
    ...readdirSync(path.join(source, "gemini-commands"))
      .sort()
      .map((file) => ({ path: `commands/${listing.name}/${file}`, content: read("gemini-commands", file) })),
    ...skills,
  ];
}

export function pluginVersion(sourceDir = pluginSourceDir()): string {
  return (JSON.parse(readFileSync(path.join(sourceDir, "plugin.json"), "utf8")) as Listing).version;
}
