#!/usr/bin/env node
// Local development in one command.
//
//   node scripts/dev.mjs setup    (pnpm dev:setup)   set everything up, then run the app at http://localhost:5173
//   node scripts/dev.mjs tunnel   (pnpm dev:tunnel)  the same on a temporary public HTTPS address, so that
//                                                    claude.ai, Claude Desktop or ChatGPT can connect and sign up
//
// Both can be run again at any time: each step is skipped when it is already done. Add --no-start
// to set up without starting. Needs Node 24 or newer and Docker; pnpm is fetched when missing.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envFile = join(root, ".env");
const LOCAL_URL = "http://localhost:5173";
const [command = "setup", ...flags] = process.argv.slice(2);

const say = (text) => console.log(`\x1b[1m▸ ${text}\x1b[0m`);
function fail(text) {
  console.error(`\x1b[31mdev: ${text}\x1b[0m`);
  process.exit(1);
}

/** pnpm as started by `pnpm …`, or the version package.json names, fetched through npx. */
function pnpm(args) {
  const started = process.env.npm_execpath;
  if (started?.includes("pnpm")) return /\.[cm]?js$/.test(started) ? [process.execPath, [started, ...args]] : [started, args];
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).packageManager.replace(/^pnpm@/, "");
  return ["npx", ["--yes", `pnpm@${version}`, ...args]];
}
function run(file, args, options = {}) {
  const result = spawnSync(file, args, { cwd: root, stdio: "inherit", ...options });
  if (result.status !== 0) fail(`${file} ${args.join(" ")} failed`);
}
const runPnpm = (...args) => run(...pnpm(args));
const has = (file, args = ["--version"]) => spawnSync(file, args, { stdio: "ignore" }).status === 0;

function setup() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 24) fail(`Node 24 or newer is needed; this is ${process.version}.`);
  if (!has("docker")) fail("Docker is needed for the development database. Install it and try again.");
  if (!has("docker", ["info"])) fail("Docker is installed but not running. Start it and try again.");

  if (!existsSync(envFile)) {
    const example = readFileSync(join(root, ".env.example"), "utf8");
    writeFileSync(envFile, example.replace(/^AUTH_SECRET=.*$/m, `AUTH_SECRET=${randomBytes(32).toString("base64url")}`));
    say("Created .env with a new AUTH_SECRET");
  } else {
    // Before the web app and the server shared one address, PUBLIC_URL pointed at the server itself.
    const env = readFileSync(envFile, "utf8");
    if (/^PUBLIC_URL=http:\/\/localhost:3000\/?$/m.test(env)) {
      writeFileSync(envFile, env.replace(/^PUBLIC_URL=.*$/m, `PUBLIC_URL=${LOCAL_URL}`));
      say(`Changed PUBLIC_URL in .env to ${LOCAL_URL}, the address the development app is opened at`);
    }
  }

  say("Installing packages");
  runPnpm("install");
  say("Starting the development database");
  runPnpm("db:up");
  say("Bringing the database up to date");
  runPnpm("db:migrate");
}

/** Runs the app in the foreground until Ctrl-C; extra environment overrides .env. */
function start(env = {}, banner = []) {
  say("Starting the server and the web app");
  const [file, args] = pnpm(["dev"]);
  const app = spawn(file, args, { cwd: root, stdio: "inherit", env: { ...process.env, ...env } });
  setTimeout(() => banner.forEach((line) => console.log(line)), 4000);
  return app;
}

/** A Cloudflare quick tunnel: a random https://….trycloudflare.com address, no account needed, gone when stopped. */
function openTunnel() {
  const target = LOCAL_URL;
  let child;
  if (has("cloudflared")) {
    child = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", target], { stdio: ["ignore", "pipe", "pipe"] });
  } else if (process.platform === "linux") {
    // The container shares the host's network so it can reach the app on localhost.
    child = spawn("docker", ["run", "--rm", "--name", "supabody-dev-tunnel", "--network", "host", "cloudflare/cloudflared:latest", "tunnel", "--no-autoupdate", "--url", target], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } else {
    fail("pnpm dev:tunnel needs cloudflared: install it (on macOS: brew install cloudflared) and try again.");
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => fail("The tunnel did not report an address within 60 seconds."), 60_000);
    const read = (chunk) => {
      const url = String(chunk).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0];
      if (url) {
        clearTimeout(timer);
        resolve({ url, child });
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", (code) => fail(`The tunnel stopped (exit code ${code}).`));
  });
}

async function tunnel() {
  say("Opening a temporary public address");
  const { url, child } = await openTunnel();
  const host = new URL(url).host;
  const mcp = `${url}/mcp`;
  const claude = `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent("Supabody (dev)")}&connectorUrl=${encodeURIComponent(mcp)}`;
  const app = start({ PUBLIC_URL: url, SUPABODY_DEV_TUNNEL_HOST: host }, [
    "",
    `\x1b[1mSupabody is reachable at ${url}\x1b[0m (until you stop this with Ctrl-C)`,
    "",
    `  Add it to Claude (claude.ai or Claude Desktop): ${claude}`,
    `  Or anywhere else, as a custom connector / MCP server: ${mcp}`,
    "",
    "  Sign in or sign up with any email address. Without SMTP, the sign-in link is printed below.",
    "  Anyone who learns the address can reach this server while it runs. The address changes each time,",
    "  so remove the old connector before adding the new one.",
    "",
  ]);
  const stop = () => {
    child.removeAllListeners("exit");
    child.kill();
    app.kill("SIGINT");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  app.on("exit", (code) => {
    child.removeAllListeners("exit");
    child.kill();
    process.exit(code ?? 0);
  });
}

const startNow = !flags.includes("--no-start");
if (command === "setup") {
  setup();
  if (startNow)
    start({}, [
      "",
      `\x1b[1mSupabody runs at ${LOCAL_URL}\x1b[0m (Ctrl-C stops it). Sign-in links are printed below until SMTP is configured.`,
      `  Claude Code: claude mcp add --transport http supabody-dev ${LOCAL_URL}/mcp, then /mcp to sign in.`,
      "  claude.ai, Claude Desktop or ChatGPT: use pnpm dev:tunnel instead.",
      "",
    ]);
} else if (command === "tunnel") {
  setup();
  if (startNow) await tunnel();
} else {
  fail(`Unknown command "${command}". Use setup or tunnel.`);
}
