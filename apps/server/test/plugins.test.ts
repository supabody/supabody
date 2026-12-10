import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import yauzl from "yauzl";
import { HOSTED_URL, PLUGIN_KINDS, buildPlugin, pluginSourceDir } from "../src/plugins/bundles.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- documents are checked field by field */
let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp({ PUBLIC_URL: "https://health.example.org", OPENAI_APPS_CHALLENGE: "openai-proof-token", GOOGLE_CONNECTED_APPS_VERIFICATION: '{"proof":"google"}' });
});
afterAll(() => t.stop());

function unzip(archive: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(archive, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const files = new Map<string, Buffer>();
      zip.on("entry", (entry: yauzl.Entry) => {
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("end", () => {
            files.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.on("end", () => resolve(files));
      zip.readEntry();
    });
  });
}

async function download(kind: string) {
  const response = await t.app.request(`/plugins/supabody-${kind}.zip`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/zip");
  const archive = Buffer.from(await response.arrayBuffer());
  return { archive, files: await unzip(archive) };
}

function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir).flatMap((name) => (statSync(path.join(dir, name)).isDirectory() ? listFiles(path.join(dir, name), `${prefix}${name}/`) : [`${prefix}${name}`]));
}

describe("plugins served by a Supabody server", () => {
  it("offers a Claude marketplace whose plugin points at this server", async () => {
    const response = await t.app.request("/plugins/marketplace.json", { headers: { origin: "https://claude.ai" } });
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    const marketplace = (await response.json()) as any;
    expect(marketplace.name).toBe("supabody");
    expect(marketplace.plugins).toHaveLength(1);
    const source = marketplace.plugins[0].source;
    expect(source).toMatchObject({ source: "archive", url: "https://health.example.org/plugins/supabody-claude.zip" });

    const { archive, files } = await download("claude");
    expect(source.sha256).toBe(createHash("sha256").update(archive).digest("hex"));
    const manifest = JSON.parse(files.get(".claude-plugin/plugin.json")!.toString());
    expect(manifest.name).toBe("supabody");
    expect(manifest.description).toContain("https://health.example.org");
    // The policy pages belong to the hosted service; a self-hosted plugin must not claim them.
    expect(manifest.privacyPolicyUrl).toBeUndefined();
    expect(JSON.parse(files.get(".mcp.json")!.toString())).toEqual({ mcpServers: { supabody: { type: "http", url: "https://health.example.org/mcp" } } });
    expect(files.get("assets/icon.png")!.subarray(1, 4).toString()).toBe("PNG");
    expect([...files.keys()].filter((name) => name.endsWith("SKILL.md")).sort()).toEqual(["skills/check-in/SKILL.md", "skills/insights/SKILL.md", "skills/log/SKILL.md", "skills/plan/SKILL.md", "skills/running-plan/SKILL.md", "skills/weekly-review/SKILL.md"]);
    // A skill's references travel with it.
    expect(files.has("skills/running-plan/references/evidence.md")).toBe(true);
  });

  it("builds the ChatGPT plugin within the listing's limits", async () => {
    const { files } = await download("chatgpt");
    const manifest = JSON.parse(files.get(".codex-plugin/plugin.json")!.toString());
    expect(manifest).toMatchObject({ name: "supabody", skills: "./skills/", mcpServers: "./.mcp.json" });
    expect(manifest.interface.displayName.length).toBeLessThanOrEqual(30);
    expect(manifest.interface.shortDescription.length).toBeLessThanOrEqual(30);
    expect(manifest.interface.defaultPrompt.length).toBeLessThanOrEqual(3);
    for (const prompt of manifest.interface.defaultPrompt) expect(prompt.length).toBeLessThanOrEqual(128);
    for (const icon of [manifest.interface.composerIcon, manifest.interface.logo]) expect(files.has(icon.replace("./", ""))).toBe(true);
    expect(JSON.parse(files.get(".mcp.json")!.toString()).mcpServers.supabody.url).toBe("https://health.example.org/mcp");
  });

  it("builds the Gemini extension with its manifest at the top", async () => {
    const { files } = await download("gemini");
    const manifest = JSON.parse(files.get("gemini-extension.json")!.toString());
    expect(manifest.mcpServers.supabody).toEqual({ httpUrl: "https://health.example.org/mcp" });
    expect(files.has(manifest.contextFileName)).toBe(true);
    expect([...files.keys()].filter((name) => name.startsWith("commands/supabody/")).sort()).toEqual(["commands/supabody/check-in.toml", "commands/supabody/log.toml", "commands/supabody/plan.toml", "commands/supabody/review.toml", "commands/supabody/running-plan.toml"]);
  });

  it("gives every skill a valid name and description", async () => {
    const { files } = await download("claude");
    for (const [name, content] of files) {
      if (!name.endsWith("SKILL.md")) continue;
      const text = content.toString();
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
      const skill = /^name: (.+)$/m.exec(front)?.[1];
      const description = /^description: (.+)$/m.exec(front)?.[1] ?? "";
      expect(skill).toBe(name.split("/")[1]);
      expect(skill).toMatch(/^[a-z0-9-]{1,64}$/);
      expect(description.length).toBeGreaterThan(20);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(text).not.toContain("{{");
    }
  });

  it("answers 404 for anything else", async () => {
    expect((await t.app.request("/plugins/supabody-other.zip")).status).toBe(404);
  });
});

describe("plugins committed to the repository", () => {
  it("match what the generator produces for the hosted service", () => {
    const root = path.join(pluginSourceDir(), "..");
    for (const kind of PLUGIN_KINDS) {
      const built = buildPlugin(kind, { baseUrl: HOSTED_URL });
      // Run `pnpm plugins:build` after changing anything under plugins/src.
      expect(listFiles(path.join(root, kind)).sort(), kind).toEqual(built.map((file) => file.path).sort());
      for (const file of built) expect(readFileSync(path.join(root, kind, file.path)).equals(Buffer.from(file.content)), `${kind}/${file.path}`).toBe(true);
    }
  });
});

describe("what assistants need from the server to connect", () => {
  it("offers every permission in the sign-in challenge, so the user can choose on the consent screen", async () => {
    const response = await t.app.request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('scope="data:read data:write clinical:read"');
  });

  it("describes the sign-in server at the root address too", async () => {
    const atRoot = (await (await t.app.request("/.well-known/oauth-authorization-server")).json()) as any;
    const atPath = (await (await t.app.request("/.well-known/oauth-authorization-server/api/auth")).json()) as any;
    expect(atRoot).toEqual(atPath);
    expect(atRoot.registration_endpoint).toBeTruthy();
    expect(atRoot.client_id_metadata_document_supported).toBe(true);
    expect(atRoot.authorization_response_iss_parameter_supported).toBe(true);
    expect(atRoot.code_challenge_methods_supported).toContain("S256");
  });

  it.each([
    ["Claude", "https://claude.ai/api/mcp/auth_callback"],
    ["ChatGPT", "https://chatgpt.com/connector_platform_oauth_redirect"],
    ["ChatGPT (older)", "https://chatgpt.com/connector/oauth/abc123"],
    ["Gemini app", "https://oauth-redirect.googleusercontent.com/r/supabody"],
    ["Gemini CLI", "http://localhost:7777/oauth/callback"],
  ])("lets %s register itself", async (name, redirect) => {
    const response = await t.app.request("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    expect(((await response.json()) as any).redirect_uris).toEqual([redirect]);
  });

  it("says on each tool which permission it needs", async () => {
    const user = await t.createUser("plugins@example.com", ["activity", "assistant_access"]);
    const assistant = await t.connectAssistant(user.api);
    const { tools } = await assistant.client.listTools();
    const scopes = (name: string) => (tools.find((tool) => tool.name === name)!._meta as any).securitySchemes[0].scopes;
    expect(scopes("get_overview")).toEqual(["data:read"]);
    expect(scopes("log_measurement")).toEqual(["data:write"]);
    await assistant.client.close();
  });

  it("serves the directory ownership proofs when configured", async () => {
    const openai = await t.app.request("/.well-known/openai-apps-challenge");
    expect(openai.headers.get("content-type")).toContain("text/plain");
    expect(await openai.text()).toBe("openai-proof-token");
    const google = await t.app.request("/.well-known/google-connected-apps");
    expect(google.headers.get("content-type")).toContain("application/json");
    expect(await google.json()).toEqual({ proof: "google" });
  });
});
