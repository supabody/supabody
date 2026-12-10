import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { E2E_PORT, E2E_URL } from "./playwright.config.js";
import { SERVER_LOG } from "./server-log.js";

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://supabody:supabody@localhost:5437/postgres";
const DB_NAME = process.env.E2E_DATABASE_NAME ?? "supabody_e2e";

/** Starts the built server (API + web app) against a fresh database. Run `pnpm build` first. */
export default async function globalSetup() {
  const serverEntry = path.resolve("../apps/server/dist/main.js");
  const webDist = path.resolve("../apps/web/dist");
  // The widget bundles, which `pnpm build` makes as well; the server offers them to assistants as ui:// resources.
  const widgetsDist = path.resolve("../packages/widgets/dist");
  if (!existsSync(serverEntry) || !existsSync(webDist) || !existsSync(widgetsDist)) {
    throw new Error("Build the app first: run `pnpm build` in the repository root.");
  }

  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${DB_NAME} with (force)`);
  await admin.query(`create database ${DB_NAME}`);
  await admin.end();
  const databaseUrl = new URL(ADMIN_URL);
  databaseUrl.pathname = `/${DB_NAME}`;

  mkdirSync(path.dirname(SERVER_LOG), { recursive: true });
  const log = createWriteStream(SERVER_LOG);
  const server = spawn("node", [serverEntry], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl.toString(),
      PUBLIC_URL: E2E_URL,
      PORT: String(E2E_PORT),
      AUTH_SECRET: "e2e-secret-e2e-secret-e2e-secret-e2e",
      WEB_DIST: webDist,
      WIDGETS_DIST: widgetsDist,
      SMTP_URL: "",
      PRIVACY_URL: "https://legal.example/privacy",
      TERMS_URL: "https://legal.example/terms",
    },
  });
  server.stdout.pipe(log);
  server.stderr.pipe(log);

  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`${E2E_URL}/healthz`)).ok) break;
    } catch {
      // not up yet
    }
    if (server.exitCode !== null) throw new Error(`Server exited early; see ${SERVER_LOG}`);
    if (Date.now() > deadline) throw new Error(`Server did not start; see ${SERVER_LOG}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  return async () => {
    server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
  };
}
