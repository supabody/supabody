import { doublePrecision, index, jsonb, pgTable, primaryKey, smallint, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { events } from "./data.js";

const userRef = () =>
  uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });
const eventRef = () =>
  uuid("event_id")
    .notNull()
    .references(() => events.id, { onDelete: "cascade" });

/**
 * Best efforts of one workout, computed from its streams (src/metrics/curves.ts).
 * A row with empty objects means "computed, nothing to report", so the backfill
 * does not look at the workout again.
 */
export const workoutCurves = pgTable(
  "workout_curves",
  {
    eventId: eventRef().primaryKey(),
    userId: userRef(),
    /** Version of the computation; rows of an older version are recomputed. */
    version: smallint("version").notNull(),
    /** Best average watts, keyed by duration in seconds: {"5": 812.4, "60": 430, …}. */
    powerW: jsonb("power_w").$type<Record<string, number>>().notNull(),
    /** Best time in seconds, keyed by distance in metres: {"1000": 232.5, "5000": 1284, …}. */
    paceS: jsonb("pace_s").$type<Record<string, number>>().notNull(),
    /** Best average heart rate, keyed by duration in seconds: {"60": 184, "1200": 171}. Used for threshold suggestions. */
    hrBpm: jsonb("hr_bpm").$type<Record<string, number>>().notNull().default({}),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("workout_curves_user_idx").on(t.userId)],
);

/** One exercise within a strength workout, in the order performed. */
export const strengthExercises = pgTable(
  "strength_exercises",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    eventId: eventRef(),
    index: smallint("index").notNull(),
    /** The name as the source or the user gave it. */
    name: text("name").notNull(),
    /** Stable id of the exercise in a catalogue when known, e.g. "fit:bench_press:barbell_bench_press". */
    canonicalExerciseId: text("canonical_exercise_id"),
    /** Exercises that share a value within one workout were done as a superset. */
    supersetGroup: text("superset_group"),
    notes: text("notes"),
  },
  (t) => [uniqueIndex("strength_exercises_event_index_uq").on(t.eventId, t.index), index("strength_exercises_user_idx").on(t.userId)],
);

export const strengthSets = pgTable(
  "strength_sets",
  {
    exerciseId: uuid("exercise_id")
      .notNull()
      .references(() => strengthExercises.id, { onDelete: "cascade" }),
    userId: userRef(),
    index: smallint("index").notNull(),
    setType: text("set_type", { enum: ["warm_up", "normal", "drop", "failure"] }).notNull().default("normal"),
    /** What weight_kg means: see LOAD_TYPES in src/metrics/strength.ts. */
    loadType: text("load_type", { enum: ["external", "bodyweight", "weighted_bodyweight", "assisted"] }).notNull().default("external"),
    reps: smallint("reps"),
    weightKg: doublePrecision("weight_kg"),
    /** Repetitions in reserve. */
    rir: doublePrecision("rir"),
    /** Rate of perceived exertion, 1–10. */
    rpe: doublePrecision("rpe"),
    /** For timed sets (a plank, a carry). */
    durationS: doublePrecision("duration_s"),
  },
  (t) => [primaryKey({ columns: [t.exerciseId, t.index] }), index("strength_sets_user_idx").on(t.userId)],
);
