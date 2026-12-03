import { index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { connections, events } from "./data.js";

/** How many records one run wrote, by kind. */
export interface SyncRunCounts {
  workouts: number;
  sleeps: number;
  samples: number;
  dailyValues: number;
  scores: number;
  cycles: number;
}

/**
 * One row per sync, handled push or history request of a connection, so a user can
 * see what happened and why a sync failed. Only the newest rows per connection are kept.
 * Messages are fixed texts plus host and status; they never hold keys, tokens or data.
 */
export const syncRuns = pgTable(
  "sync_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    /** schedule = regular poll; manual = the user connected or asked; push = the provider sent or announced data; backfill = a request for history. */
    trigger: text("trigger", { enum: ["schedule", "manual", "push", "backfill"] }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    /** skipped = nothing was attempted, for the reason in `message`. */
    outcome: text("outcome", { enum: ["success", "failed", "skipped"] }).notNull(),
    records: jsonb("records").$type<SyncRunCounts>().notNull(),
    /** A ProviderFailure kind, or "unexpected". Null unless the run failed. */
    errorKind: text("error_kind"),
    message: text("message"),
  },
  (t) => [index("sync_runs_connection_started_idx").on(t.connectionId, t.startedAt)],
);

/** A menstrual cycle: the event starts on the first day of the period. Lengths are whole days; null = not reported. */
export const menstrualCycleDetails = pgTable("menstrual_cycle_details", {
  eventId: uuid("event_id")
    .primaryKey()
    .references(() => events.id, { onDelete: "cascade" }),
  periodLengthDays: integer("period_length_days"),
  /** Length of the finished cycle. Null while the cycle is still running. */
  cycleLengthDays: integer("cycle_length_days"),
  /** The provider's estimate for a cycle that is still running. */
  predictedCycleLengthDays: integer("predicted_cycle_length_days"),
});
