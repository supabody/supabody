import { scheduleActivePrograms } from "./strength/programs.js";
import { serve } from "@hono/node-server";
import { removeStaleExportFolders } from "./api/export-guard.js";
import { createChunkedUploads } from "./ingest/chunked-upload.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/index.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { backfillWorkoutCurves } from "./ingest/curves.js";
import { backfillWorkoutMetrics } from "./ingest/writer.js";
import { createJobHandlers, startJobs } from "./jobs/index.js";
import { initErrorReporting, reportError } from "./errors.js";
import { createMailer } from "./mail.js";
import { markMissedPlanned } from "./planning/match.js";
import { createPlanning } from "./planning/push.js";
import { createProviders } from "./providers/service.js";

const config = loadConfig();
initErrorReporting(config.sentry && { dsn: config.sentry.dsn, environment: config.sentry.environment, release: config.source.commit });
await runMigrations(config.databaseUrl);

const { db, pool } = createDb(config.databaseUrl);
const stops: Array<() => Promise<void>> = [];

// Providers queue jobs and jobs call providers, so each gets the other lazily.
const providers = createProviders({ db, config, jobs: () => jobs });
const planning = createPlanning({ db, providers, jobs: () => jobs });
const handlers = createJobHandlers(
  { db },
  {
    "provider-sync": ({ connectionId, trigger }) => providers.runSync(connectionId, trigger),
    "provider-webhook": ({ rawPayloadId }) => providers.runPush(rawPayloadId),
    "provider-backfill": ({ connectionId, start }) => providers.runBackfill(connectionId, start),
    "push-planned-workouts": ({ userId }) => planning.syncPushes(userId).then(() => undefined),
  },
);
const jobs = await startJobs({
  db,
  databaseUrl: config.databaseUrl,
  handlers: () => handlers,
  runWorkers: config.role !== "web",
  pollProviders: () => providers.enqueueDueSyncs(),
  housekeeping: { rawPayloadRetentionDays: config.rawPayloadRetentionDays },
  hourly: [
    ["settling past planned workouts", () => markMissedPlanned(db)],
    ["scheduling strength programs", () => scheduleActivePrograms(db, planning)],
    ["queueing planned-workout pushes", () => planning.syncAllPushes()],
  ],
});
stops.push(() => jobs.stop());
if (config.role !== "web") console.log("Background jobs started");
// Workouts stored before best efforts existed (or computed by an older version) are caught up in the background.
// Workouts whose load and shape came from an older model are recomputed, then each user's daily load.
if (config.role !== "web") void backfillWorkoutMetrics(db).then((count) => count && console.log(`Training load recomputed for ${count} stored workouts`), (error: unknown) => {
    console.error("[metrics] backfill failed", error);
    reportError(error, { job: "metrics-backfill" });
  });
if (config.role !== "web") void backfillWorkoutCurves(db).then((count) => count && console.log(`Best efforts computed for ${count} stored workouts`), (error: unknown) => {
    console.error("[curves] backfill failed", error);
    reportError(error, { job: "curves-backfill" });
  });

if (config.role !== "worker") {
  // What an export left in the temporary directory when the process was killed.
  void removeStaleExportFolders().then((removed) => removed.length && console.log(`Removed ${removed.length} leftover export folders`));
  // Uploads sent in parts that were never finished (each new upload also clears these).
  void createChunkedUploads().removeStale().then((removed) => removed.length && console.log(`Removed ${removed.length} unfinished uploads`));
  const auth = createAuth({ db, config, mailer: createMailer(config) });
  const app = createApp({ db, auth, config, jobs, providers, planning });
  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    console.log(`Supabody listening on port ${info.port} (${config.publicUrl})`);
  });
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const stop of stops) await stop().catch((error: unknown) => console.error(error));
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
