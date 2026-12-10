import { and, lt, ne } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { reportError } from "../errors.js";
import { rawPayloads, verifications } from "../db/schema/index.js";
import { purgeOldPlannedMeals } from "../ingest/meal-plan.js";

export interface HousekeepingSettings {
  /** Days to keep provider responses and webhook bodies; null keeps them for good. */
  rawPayloadRetentionDays: number | null;
}

/**
 * Deletes stored provider API responses and webhook bodies older than the retention
 * period. They exist to re-read or debug a mapping; the canonical records made from
 * them stay, and rows that pointed at a deleted payload have that pointer cleared
 * by the database (ON DELETE SET NULL).
 *
 * Files the user uploaded (provider "file") are never deleted here. They are the
 * user's originals, often the only copy of history a provider will not send again,
 * and the import list and the "already imported" check are read from those rows.
 * They go when the user deletes the account.
 */
export async function purgeRawPayloads(db: Db, retentionDays: number | null, now: Date = new Date()): Promise<number> {
  if (retentionDays === null) return 0;
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
  const removed = await db
    .delete(rawPayloads)
    .where(and(ne(rawPayloads.provider, "file"), lt(rawPayloads.receivedAt, cutoff)))
    .returning({ id: rawPayloads.id });
  return removed.length;
}

/**
 * Runs every step of a periodic job even when an earlier one fails, so one broken
 * step never keeps the others from running. Failures are logged as they happen
 * and thrown together at the end, which lets the job queue retry the run; every
 * step is safe to repeat.
 */
export async function runSteps(steps: Array<[name: string, run: () => Promise<unknown>]>): Promise<void> {
  const failures: unknown[] = [];
  for (const [name, run] of steps) {
    try {
      await run();
    } catch (error) {
      console.error(`[jobs] ${name} failed`, error);
      reportError(error, { job: name });
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, `${failures.length} of ${steps.length} periodic steps failed`);
}

/** The hourly clean-up. */
export async function runHousekeeping(db: Db, settings: HousekeepingSettings, now: Date = new Date()): Promise<void> {
  // Expired sign-in links and other one-time tokens.
  await db.delete(verifications).where(lt(verifications.expiresAt, now));
  const purged = await purgeRawPayloads(db, settings.rawPayloadRetentionDays, now);
  if (purged > 0) console.log(`[jobs] deleted ${purged} provider payloads older than ${settings.rawPayloadRetentionDays} days`);
  // Planned meals a week past their date, eaten or not: a plan is not a record of what was eaten.
  await purgeOldPlannedMeals(db, now);
}
