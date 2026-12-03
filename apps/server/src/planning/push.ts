import { and, eq, inArray, sql } from "drizzle-orm";
import { readConsents } from "../api/consents.js";
import { readProfile } from "../api/profile.js";
import { sha256Hex } from "../crypto.js";
import type { Db } from "../db/client.js";
import { plannedWorkoutPushes, plannedWorkouts, workoutPushSettings } from "../db/schema/index.js";
import { addDays, localDateInZone } from "../ingest/time.js";
import type { Jobs } from "../jobs/index.js";
import { ProviderError } from "../providers/http.js";
import type { Providers } from "../providers/service.js";
import type { ProviderId, PushableWorkout } from "../providers/types.js";
import { type PlannedView, listPlanned, thresholdLookup } from "./store.js";

/** Planned workouts from today through this many days ahead are kept on the provider's calendar. */
export const PUSH_WINDOW_DAYS = 14;

const FAILURE_TEXT: Record<string, string> = {
  credentials: "The provider rejected the connection. The user needs to connect it again under Settings → Data sources.",
  rate_limited: "The provider is limiting requests. It will be tried again within the hour.",
  denied: "The provider refused this workout.",
  not_found: "The provider could not find the calendar.",
  unavailable: "The provider could not be reached. It will be tried again within the hour.",
};

export const PAUSED_TEXT =
  "Sending is paused because the user switched off \"Activities\" under Settings → Privacy and data in Dynadash. Upcoming workouts already sent are removed from this calendar; sending starts again when they switch it back on.";

export interface PushTarget {
  provider: string;
  name: string;
  /** Whether this connection can receive workouts at all. */
  supported: boolean;
  /** Whether workouts are being sent: the user switched sending on and lets Dynadash keep activity data. */
  enabled: boolean;
  /** Why nothing is sent (it cannot receive workouts, or sending is paused) and what to do instead. */
  reason?: string;
}

export interface PushReport {
  provider: string;
  pushed: number;
  unchanged: number;
  removed: number;
  failed: Array<{ id: string; error: string }>;
  warnings: Array<{ id: string; date: string; name: string; warnings: string[] }>;
}

export function pushable(view: PlannedView, thresholds: PushableWorkout["thresholds"]): PushableWorkout {
  return {
    id: view.id,
    name: view.name,
    description: view.description,
    sport: view.sport,
    subSport: view.subSport,
    environment: view.environment ?? null,
    date: view.date,
    timeOfDay: view.timeOfDay,
    durationS: view.planned.durationS,
    distanceM: view.planned.distanceM,
    load: view.planned.load,
    blocks: view.blocks?.length ? view.blocks : null,
    thresholds,
  };
}

/**
 * A run holds one database connection for its per-user lock and takes others from the
 * pool for its queries. Were every pooled connection held by a waiting run, none could
 * go on. So only this many runs hold a lock at once in one process; the rest queue here,
 * holding nothing.
 */
const MAX_LOCK_HOLDERS = 2;

/** Lets at most `max` calls run at a time; later ones wait their turn in order. */
export function createLimiter(max: number) {
  let free = max;
  const waiting: Array<() => void> = [];
  return async function limited<T>(run: () => Promise<T>): Promise<T> {
    // A slot handed over by a finishing call is never counted as free, so nobody can slip in between.
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

/** Keeps the providers' calendars in step with the planned workouts of the next two weeks. */
export function createPlanning(deps: { db: Db; providers: Pick<Providers, "pushTargets" | "pushWorkout">; jobs: () => Jobs }) {
  const { db } = deps;
  const lockSlots = createLimiter(MAX_LOCK_HOLDERS);

  async function targets(userId: string): Promise<PushTarget[]> {
    const [connected, settings, consents] = await Promise.all([
      deps.providers.pushTargets(userId),
      db.select().from(workoutPushSettings).where(eq(workoutPushSettings.userId, userId)),
      readConsents(db, userId),
    ]);
    // Plans belong to the "activity" category. Without the user's consent to it nothing of the plan leaves
    // Dynadash, and what was sent for the coming days is taken back, exactly as when sending is switched off.
    const allowed = consents.some((consent) => consent.category === "activity" && consent.granted);
    return connected.map((target) => {
      const switchedOn = target.supported && settings.some((setting) => setting.provider === target.provider && setting.enabled);
      return {
        provider: target.provider,
        name: target.name,
        supported: target.supported,
        enabled: switchedOn && allowed,
        ...(target.supported ? (switchedOn && !allowed ? { reason: PAUSED_TEXT } : {}) : { reason: target.reason }),
      };
    });
  }

  async function syncProvider(userId: string, provider: ProviderId, active: boolean, today: string): Promise<PushReport> {
    const report: PushReport = { provider, pushed: 0, unchanged: 0, removed: 0, failed: [], warnings: [] };
    const windowEnd = addDays(today, PUSH_WINDOW_DAYS - 1);
    const rows = await db.select().from(plannedWorkoutPushes).where(and(eq(plannedWorkoutPushes.userId, userId), eq(plannedWorkoutPushes.provider, provider)));
    const rowOf = new Map(rows.map((row) => [row.plannedWorkoutId, row]));
    let stop = false;
    const failed = async (id: string, error: unknown, keep: Partial<typeof plannedWorkoutPushes.$inferInsert> = {}) => {
      if (!(error instanceof ProviderError)) throw error;
      if (error.kind === "credentials" || error.kind === "rate_limited") stop = true;
      const text = FAILURE_TEXT[error.kind]!;
      report.failed.push({ id, error: text });
      const values = { state: "failed" as const, error: text, updatedAt: new Date(), ...keep };
      await db.insert(plannedWorkoutPushes).values({ plannedWorkoutId: id, provider, userId, ...values }).onConflictDoUpdate({ target: [plannedWorkoutPushes.plannedWorkoutId, plannedWorkoutPushes.provider], set: values });
    };

    const known = rows.length ? await db.select().from(plannedWorkouts).where(and(eq(plannedWorkouts.userId, userId), inArray(plannedWorkouts.id, rows.map((row) => row.plannedWorkoutId)))) : [];
    const plannedOf = new Map(known.map((row) => [row.id, row]));

    if (active) {
      const thresholds = await thresholdLookup(db, userId);
      /** Sends one workout unless the provider already has exactly this. Returns false when nothing was sent. */
      const send = async (view: PlannedView): Promise<boolean> => {
        const workout = pushable(view, thresholds(view.date));
        const contentHash = sha256Hex(JSON.stringify(workout));
        const existing = rowOf.get(view.id);
        if (existing?.state === "pushed" && existing.contentHash === contentHash) return false;
        try {
          const result = (await deps.providers.pushWorkout(userId, provider, { workout, externalId: existing?.externalId ?? null }))!;
          const values = { externalId: result.externalId, state: "pushed" as const, pushedAt: new Date(), contentHash, warnings: result.warnings, error: null, updatedAt: new Date() };
          await db.insert(plannedWorkoutPushes).values({ plannedWorkoutId: view.id, provider, userId, ...values }).onConflictDoUpdate({ target: [plannedWorkoutPushes.plannedWorkoutId, plannedWorkoutPushes.provider], set: values });
          report.pushed++;
          if (result.warnings.length) report.warnings.push({ id: view.id, date: view.date, name: view.name, warnings: result.warnings });
        } catch (error) {
          await failed(view.id, error, { contentHash: null });
        }
        return true;
      };

      const due = (await listPlanned(db, userId, { from: today, to: windowEnd }, { withSteps: true })).filter((view) => view.status === "planned");
      for (const view of due) {
        if (stop) break;
        if (await send(view)) continue;
        report.unchanged++;
        const existing = rowOf.get(view.id)!;
        if (existing.warnings.length) report.warnings.push({ id: view.id, date: view.date, name: view.name, warnings: existing.warnings });
      }

      // A workout that was sent and then moved to a past day would stay on its old day on the provider's calendar:
      // it is sent once more so the entry moves with it. Only entries changed since they were last looked at
      // (or whose last attempt failed) are examined, so untouched history costs nothing.
      const movedBack = rows.filter((row) => {
        const planned = plannedOf.get(row.plannedWorkoutId);
        if (!planned || !row.externalId || row.state === "remove" || planned.scheduledDate >= today) return false;
        if (planned.status === "completed" || planned.status === "skipped") return false;
        return row.state === "failed" || planned.updatedAt > row.updatedAt;
      });
      const past = movedBack.length ? await listPlanned(db, userId, { ids: movedBack.map((row) => row.plannedWorkoutId) }, { withSteps: true }) : [];
      for (const view of past) {
        if (stop) break;
        if (await send(view)) continue;
        await db.update(plannedWorkoutPushes).set({ updatedAt: new Date() }).where(and(eq(plannedWorkoutPushes.plannedWorkoutId, view.id), eq(plannedWorkoutPushes.provider, provider)));
      }
    }

    // Entries to take off the provider's calendar: deleted, skipped, moved beyond the window, or sending switched off.
    // Past and completed entries stay: they are the athlete's history there.
    for (const row of rows) {
      if (stop) break;
      const planned = plannedOf.get(row.plannedWorkoutId);
      const gone = !planned || row.state === "remove";
      const withdraw = planned && planned.scheduledDate >= today && (planned.status === "skipped" || (planned.status === "planned" && (planned.scheduledDate > windowEnd || !active)));
      if (!gone && !withdraw) continue;
      const drop = () => db.delete(plannedWorkoutPushes).where(and(eq(plannedWorkoutPushes.plannedWorkoutId, row.plannedWorkoutId), eq(plannedWorkoutPushes.provider, provider)));
      if (!row.externalId) {
        await drop();
        continue;
      }
      try {
        await deps.providers.pushWorkout(userId, provider, { remove: row.externalId });
        await drop();
        report.removed++;
      } catch (error) {
        await failed(row.plannedWorkoutId, error, { state: gone ? "remove" : "failed" });
      }
    }
    return report;
  }

  return {
    targets,

    /** Switches sending to one provider on or off. Returns the previous setting. */
    async setEnabled(userId: string, provider: string, enabled: boolean): Promise<boolean> {
      const [previous] = await db.select().from(workoutPushSettings).where(and(eq(workoutPushSettings.userId, userId), eq(workoutPushSettings.provider, provider)));
      await db.insert(workoutPushSettings).values({ userId, provider, enabled }).onConflictDoUpdate({ target: [workoutPushSettings.userId, workoutPushSettings.provider], set: { enabled, updatedAt: new Date() } });
      return previous?.enabled ?? false;
    },

    /** Marks a deleted planned workout's calendar entries for removal. Call before deleting the row. */
    async markRemoved(userId: string, plannedWorkoutIds: string[]): Promise<void> {
      if (plannedWorkoutIds.length === 0) return;
      await db.update(plannedWorkoutPushes).set({ state: "remove", updatedAt: new Date() }).where(and(eq(plannedWorkoutPushes.userId, userId), inArray(plannedWorkoutPushes.plannedWorkoutId, plannedWorkoutIds)));
    },

    /** After a change to planned workouts: brings the providers in step in the background. Does nothing when no provider takes workouts. */
    async requestPush(userId: string): Promise<void> {
      const [pending] = await db.select({ id: plannedWorkoutPushes.plannedWorkoutId }).from(plannedWorkoutPushes).where(eq(plannedWorkoutPushes.userId, userId)).limit(1);
      if (!pending && !(await targets(userId)).some((target) => target.enabled)) return;
      await deps.jobs().enqueue("push-planned-workouts", { userId });
    },

    /** Brings every provider in step now. One run per user at a time, so two runs never create the same entry twice. */
    async syncPushes(userId: string): Promise<PushReport[]> {
      const profile = await readProfile(db, userId);
      const today = localDateInZone(new Date(), profile.timeZone);
      const all = await targets(userId);
      return lockSlots(() => db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`push:${userId}`}))`);
        const reports: PushReport[] = [];
        for (const target of all.filter((candidate) => candidate.supported)) reports.push(await syncProvider(userId, target.provider as ProviderId, target.enabled, today));
        // Rows for providers that are no longer connected can never be acted on.
        const connected = all.filter((target) => target.supported).map((target) => target.provider);
        const orphaned = await db.select().from(plannedWorkoutPushes).where(eq(plannedWorkoutPushes.userId, userId));
        for (const row of orphaned.filter((candidate) => !connected.includes(candidate.provider))) {
          await db.delete(plannedWorkoutPushes).where(and(eq(plannedWorkoutPushes.plannedWorkoutId, row.plannedWorkoutId), eq(plannedWorkoutPushes.provider, row.provider)));
        }
        return reports;
      }));
    },

    /** Job, hourly: every user with sending switched on, so the window rolls forward day by day and failures are retried. */
    async syncAllPushes(): Promise<number> {
      const users = await db.selectDistinct({ userId: workoutPushSettings.userId }).from(workoutPushSettings).where(eq(workoutPushSettings.enabled, true));
      for (const { userId } of users) await deps.jobs().enqueue("push-planned-workouts", { userId });
      return users.length;
    },
  };
}

export type Planning = ReturnType<typeof createPlanning>;
