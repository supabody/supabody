import { PgBoss } from "pg-boss";
import type { Db } from "../db/client.js";
import { reportError } from "../errors.js";
import { processFilePayload } from "../ingest/import.js";
import { type HousekeepingSettings, runHousekeeping, runSteps } from "./housekeeping.js";

/** Every background job and the data it carries. */
export interface JobData {
  "ingest-file": { rawPayloadId: string };
  "provider-sync": { connectionId: string; trigger?: "schedule" | "manual" | "push" };
  "provider-webhook": { rawPayloadId: string };
  /** `start` plans the history requests after a connect; without it the next planned request is sent. */
  "provider-backfill": { connectionId: string; start?: { lastDataAt: string | null } };
  "push-planned-workouts": { userId: string };
}
export type JobName = keyof JobData;
export type JobHandlers = { [K in JobName]: (data: JobData[K]) => Promise<void> };

export interface Jobs {
  enqueue<K extends JobName>(name: K, data: JobData[K], options?: { delaySeconds?: number }): Promise<void>;
  stop(): Promise<void>;
}

/** Handlers that other modules add to (provider sync and webhooks are registered by src/providers). */
export function createJobHandlers(deps: { db: Db }, extra: Partial<JobHandlers> = {}): JobHandlers {
  const unconfigured = (name: string) => async () => {
    throw new Error(`No handler registered for job ${name}`);
  };
  return {
    "ingest-file": async ({ rawPayloadId }) => {
      const outcome = await processFilePayload(deps.db, rawPayloadId);
      // Unsupported files are recorded on the payload; only unexpected failures are retried.
      if (outcome.status === "failed") throw new Error(outcome.reason);
    },
    "provider-sync": unconfigured("provider-sync"),
    "provider-webhook": unconfigured("provider-webhook"),
    "provider-backfill": unconfigured("provider-backfill"),
    "push-planned-workouts": unconfigured("push-planned-workouts"),
    ...extra,
  };
}

/** Runs jobs immediately in-process. For tests. */
export function createInlineJobs(handlers: () => JobHandlers): Jobs & { failures: unknown[] } {
  const failures: unknown[] = [];
  return {
    failures,
    async enqueue(name, data) {
      await handlers()[name](data).catch((error: unknown) => failures.push(error));
    },
    async stop() {},
  };
}

const HOUSEKEEPING = "housekeeping";
const POLL_PROVIDERS = "poll-providers";
const CONCURRENCY: Record<JobName, number> = { "ingest-file": 2, "provider-sync": 2, "provider-webhook": 2, "provider-backfill": 1, "push-planned-workouts": 2 };

/**
 * Background jobs on pg-boss, inside Postgres, so self-hosters need no extra
 * service. Every process can enqueue; only worker processes run jobs.
 */
export async function startJobs(deps: {
  db: Db;
  databaseUrl: string;
  handlers: () => JobHandlers;
  runWorkers: boolean;
  pollProviders?: () => Promise<unknown>;
  housekeeping?: HousekeepingSettings;
  /** Further hourly work, each step run whether or not the ones before it succeeded. */
  hourly?: Array<[name: string, run: () => Promise<unknown>]>;
}): Promise<Jobs> {
  const boss = new PgBoss({ connectionString: deps.databaseUrl, schema: "pgboss" });
  boss.on("error", (error) => {
    console.error("[jobs]", error);
    reportError(error, { job: "pg-boss" });
  });
  await boss.start();
  const names = Object.keys(CONCURRENCY) as JobName[];
  for (const name of [...names, HOUSEKEEPING, POLL_PROVIDERS]) await boss.createQueue(name, { retryLimit: 3, retryDelay: 30, retryBackoff: true });

  if (deps.runWorkers) {
    for (const name of names) {
      await boss.work<JobData[typeof name]>(name, { localConcurrency: CONCURRENCY[name] }, async ([job]) => {
        if (job) await (deps.handlers()[name] as (data: unknown) => Promise<void>)(job.data).catch((error: unknown) => {
          reportError(error, { job: name });
          throw error;
        });
      });
    }
    await boss.schedule(HOUSEKEEPING, "17 * * * *");
    // Connections without push (personal keys, Intervals.icu) are polled.
    await boss.schedule(POLL_PROVIDERS, "*/15 * * * *");
    await boss.work(POLL_PROVIDERS, async () => {
      await deps.pollProviders?.().catch((error: unknown) => {
        reportError(error, { job: POLL_PROVIDERS });
        throw error;
      });
    });
    await boss.work(HOUSEKEEPING, async () => {
      await runSteps([
        ["housekeeping", () => runHousekeeping(deps.db, deps.housekeeping ?? { rawPayloadRetentionDays: null })],
        ...(deps.hourly ?? []),
      ]);
    });
  }

  return {
    async enqueue(name, data, options) {
      await boss.send(name, data, options?.delaySeconds ? { startAfter: options.delaySeconds } : {});
    },
    stop: () => boss.stop(),
  };
}
