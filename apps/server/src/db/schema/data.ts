import { sql } from "drizzle-orm";
import {
  bigserial, boolean, customType, date, doublePrecision, index, integer, jsonb, pgTable, primaryKey, real,
  smallint, text, timestamp, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth.js";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
const tz = (name: string) => timestamp(name, { withTimezone: true });
const userRef = () =>
  uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });

/** A user's link to one provider (Garmin, Intervals.icu, …). */
export const connections = pgTable(
  "connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    provider: text("provider").notNull(),
    /** partner = the instance's approved app; personal = the user's own key or self-registered app. */
    credentialMode: text("credential_mode", { enum: ["partner", "personal"] }).notNull(),
    status: text("status", { enum: ["active", "error", "revoked"] }).notNull().default("active"),
    statusDetail: text("status_detail"),
    externalUserId: text("external_user_id"),
    /** Encrypted JSON (see src/crypto.ts): tokens or API keys. Never returned by the API. */
    credentials: text("credentials").notNull(),
    scopes: text("scopes"),
    /** Adapter-owned sync position (e.g. newest record seen). */
    syncState: jsonb("sync_state").$type<Record<string, unknown>>().notNull().default({}),
    lastSyncedAt: tz("last_synced_at"),
    /** Adapter-owned record of history requests (BackfillState in src/providers/types.ts). Apart from syncState because pushes arrive while it changes. */
    backfillState: jsonb("backfill_state").$type<Record<string, unknown>>(),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("connections_user_provider_uq").on(t.userId, t.provider),
    index("connections_provider_external_idx").on(t.provider, t.externalUserId),
  ],
);

/** The device or app a record came from. `key` is the most specific identity available. */
export const dataSources = pgTable(
  "data_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    /** Provider or origin: garmin, intervals_icu, file, manual, assistant. */
    provider: text("provider").notNull(),
    connectionId: uuid("connection_id").references(() => connections.id, { onDelete: "set null" }),
    /** device:<serial> → app:<id>:<model> → model:<manufacturer>:<model> → "default". */
    key: text("key").notNull(),
    manufacturer: text("manufacturer"),
    deviceModel: text("device_model"),
    deviceType: text("device_type", { enum: ["watch", "bike_computer", "ring", "band", "scale", "phone", "app", "other"] }),
    createdAt: tz("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("data_sources_identity_uq").on(t.userId, t.provider, t.key)],
);

/** Everything received, exactly as received. Canonical tables can be rebuilt from here. */
export const rawPayloads = pgTable(
  "raw_payloads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    provider: text("provider").notNull(),
    /** What it is: fit, gpx, tcx, or a provider payload type such as "activities". */
    kind: text("kind").notNull(),
    connectionId: uuid("connection_id").references(() => connections.id, { onDelete: "set null" }),
    filename: text("filename"),
    contentHash: text("content_hash").notNull(),
    json: jsonb("json"),
    file: bytea("file"),
    status: text("status", { enum: ["pending", "processed", "failed", "skipped"] }).notNull().default("pending"),
    error: text("error"),
    receivedAt: tz("received_at").notNull().defaultNow(),
    processedAt: tz("processed_at"),
  },
  (t) => [
    uniqueIndex("raw_payloads_dedup_uq").on(t.userId, t.provider, t.kind, t.contentHash),
    index("raw_payloads_user_received_idx").on(t.userId, t.receivedAt),
  ],
);

/** Sessions: anything with a start and an end. */
export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    dataSourceId: uuid("data_source_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    /** The provider's id for this record; null only when the source has none. */
    externalId: text("external_id"),
    category: text("category", { enum: ["workout", "sleep", "menstrual_cycle", "meal", "hydration"] }).notNull(),
    name: text("name"),
    startAt: tz("start_at").notNull(),
    endAt: tz("end_at").notNull(),
    /** Local offset at the start, in seconds east of UTC; null when the source did not say. */
    utcOffsetSeconds: integer("utc_offset_seconds"),
    timeZone: text("time_zone"),
    /** Calendar date the event belongs to in the user's local time (sleep: the wake-up date). */
    localDate: date("local_date", { mode: "string" }).notNull(),
    entryMethod: text("entry_method", { enum: ["device", "file", "manual", "assistant"] }).notNull(),
    /** Provider's own finality marker, for records it may still revise. */
    providerState: text("provider_state"),
    rawPayloadId: uuid("raw_payload_id").references(() => rawPayloads.id, { onDelete: "set null" }),
    /** Set when this is the same real-world session as a better-ranked event. */
    duplicateOf: uuid("duplicate_of"),
    /** Fields changed through the assistant; later syncs leave these alone. */
    editedFields: jsonb("edited_fields").$type<string[]>().notNull().default([]),
    revision: integer("revision").notNull().default(1),
    deletedAt: tz("deleted_at"),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("events_source_external_uq").on(t.dataSourceId, t.category, t.externalId).where(sql`${t.externalId} is not null`),
    uniqueIndex("events_source_time_uq").on(t.dataSourceId, t.category, t.startAt, t.endAt).where(sql`${t.externalId} is null`),
    index("events_user_start_idx").on(t.userId, t.category, t.startAt),
  ],
);

const eventPk = () =>
  uuid("event_id")
    .primaryKey()
    .references(() => events.id, { onDelete: "cascade" });

export const workoutDetails = pgTable("workout_details", {
  eventId: eventPk(),
  sport: text("sport").notNull(),
  subSport: text("sub_sport").notNull().default("generic"),
  elapsedTimeS: real("elapsed_time_s"),
  movingTimeS: real("moving_time_s"),
  distanceM: doublePrecision("distance_m"),
  elevationGainM: real("elevation_gain_m"),
  elevationLossM: real("elevation_loss_m"),
  avgHrBpm: real("avg_hr_bpm"),
  maxHrBpm: real("max_hr_bpm"),
  avgPowerW: real("avg_power_w"),
  maxPowerW: real("max_power_w"),
  normalizedPowerW: real("normalized_power_w"),
  avgSpeedMps: real("avg_speed_mps"),
  maxSpeedMps: real("max_speed_mps"),
  avgCadenceRpm: real("avg_cadence_rpm"),
  maxCadenceRpm: real("max_cadence_rpm"),
  energyKcal: real("energy_kcal"),
  workKj: real("work_kj"),
  avgTemperatureC: real("avg_temperature_c"),
  poolLengthM: real("pool_length_m"),
  startLat: doublePrecision("start_lat"),
  startLng: doublePrecision("start_lng"),
  /** Computed by Supabody from streams and the athlete settings in force on the day. */
  intensityFactor: real("intensity_factor"),
  trainingStress: real("training_stress"),
  trainingStressMethod: text("training_stress_method", { enum: ["power", "heart_rate", "pace", "provider", "effort"] }),
  /** The provider's own figure, kept so it can be used again when Supabody can no longer compute one (thresholds removed). */
  providerTrainingStress: real("provider_training_stress"),
  /** Seconds in each zone, lowest zone first. */
  hrZoneSeconds: jsonb("hr_zone_seconds").$type<number[]>(),
  powerZoneSeconds: jsonb("power_zone_seconds").$type<number[]>(),
  /** How hard the session felt, 1–10 (RPE), and how the user felt, 1 (awful) to 5 (great). Entered through an assistant. */
  perceivedEffort: smallint("perceived_effort"),
  /** Version of the computation that produced the derived values (load, shape, zone times); older rows are recomputed by the backfill. */
  metricsVersion: smallint("metrics_version").notNull().default(0),
  /** One-line description of the workout's shape, e.g. "6×5 min hard, 2 min easy (45 min total)", and the hard stretches it was read from. */
  shape: text("shape"),
  workIntervals: jsonb("work_intervals").$type<Array<{ startS: number; durationS: number; avg: number; signal: "power" | "pace" | "heart_rate" }>>(),
  feel: smallint("feel"),
  /** The user's own words about the workout, e.g. from the finish screen of a gym session. */
  notes: text("notes"),
});

export const workoutLaps = pgTable(
  "workout_laps",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    index: smallint("index").notNull(),
    startAt: tz("start_at").notNull(),
    elapsedTimeS: real("elapsed_time_s"),
    movingTimeS: real("moving_time_s"),
    distanceM: doublePrecision("distance_m"),
    avgHrBpm: real("avg_hr_bpm"),
    maxHrBpm: real("max_hr_bpm"),
    avgPowerW: real("avg_power_w"),
    avgSpeedMps: real("avg_speed_mps"),
    avgCadenceRpm: real("avg_cadence_rpm"),
    elevationGainM: real("elevation_gain_m"),
    /** manual, time, distance, position, session_end, … so auto-splits can be told from button presses. */
    triggerMethod: text("trigger_method"),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.index] })],
);

/** Second-by-second data: one compressed column per workout and channel. */
export const workoutStreams = pgTable(
  "workout_streams",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** elapsed_s, timer_s, heart_rate, power, speed, cadence, altitude, distance, lat, lng, temperature. */
    channel: text("channel").notNull(),
    sampleCount: integer("sample_count").notNull(),
    /** See src/ingest/streams.ts for the encoding. */
    data: bytea("data").notNull(),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.channel] })],
);

export const sleepDetails = pgTable("sleep_details", {
  eventId: eventPk(),
  isNap: boolean("is_nap").notNull().default(false),
  inBedS: real("in_bed_s"),
  asleepS: real("asleep_s"),
  deepS: real("deep_s"),
  lightS: real("light_s"),
  remS: real("rem_s"),
  awakeS: real("awake_s"),
  efficiencyPct: real("efficiency_pct"),
  latencyS: real("latency_s"),
  /** Stage changes in order: each stage lasts until the next entry. */
  stages: jsonb("stages").$type<Array<{ at: string; stage: "awake" | "light" | "deep" | "rem" | "asleep" | "out_of_bed" }>>(),
});

/** Catalogue mirror of METRIC_TYPES in @supabody/shared, kept in sync at startup for SQL joins. */
export const metricTypes = pgTable("metric_types", {
  id: smallint("id").primaryKey(),
  code: text("code").notNull().unique(),
  unit: text("unit").notNull(),
  kind: text("kind").notNull(),
  category: text("category").notNull(),
  label: text("label").notNull(),
});

/** All non-workout time series. Each metric is stored here once, whatever its source. */
export const samples = pgTable(
  "samples",
  {
    userId: userRef(),
    dataSourceId: uuid("data_source_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    metricId: smallint("metric_id").notNull(),
    recordedAt: tz("recorded_at").notNull(),
    utcOffsetSeconds: integer("utc_offset_seconds"),
    /** Length of the window the value covers; null for a point reading. */
    windowSeconds: integer("window_seconds"),
    value: doublePrecision("value").notNull(),
    /** A short remark on a reading entered by hand ("after breakfast", "left arm"); null otherwise. */
    note: text("note"),
  },
  (t) => [
    primaryKey({ columns: [t.dataSourceId, t.metricId, t.recordedAt] }),
    index("samples_user_metric_time_idx").on(t.userId, t.metricId, t.recordedAt),
  ],
);

/** Per-day values, keyed by local calendar date. Provider totals and our own roll-ups are kept apart. */
export const dailyAggregates = pgTable(
  "daily_aggregates",
  {
    userId: userRef(),
    dataSourceId: uuid("data_source_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    metricId: smallint("metric_id").notNull(),
    localDate: date("local_date", { mode: "string" }).notNull(),
    computedBy: text("computed_by", { enum: ["provider", "supabody"] }).notNull(),
    sum: doublePrecision("sum"),
    avg: doublePrecision("avg"),
    min: doublePrecision("min"),
    max: doublePrecision("max"),
    last: doublePrecision("last"),
    count: integer("count"),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.dataSourceId, t.metricId, t.localDate, t.computedBy] }),
    index("daily_aggregates_user_metric_date_idx").on(t.userId, t.metricId, t.localDate),
  ],
);

/** Provider-computed scores (sleep, readiness, recovery, …) in one generic shape. */
export const scores = pgTable(
  "scores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    dataSourceId: uuid("data_source_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["sleep", "readiness", "recovery", "strain", "stress", "body_battery", "activity"] }).notNull(),
    localDate: date("local_date", { mode: "string" }).notNull(),
    value: real("value").notNull(),
    scaleMax: real("scale_max"),
    qualifier: text("qualifier"),
    components: jsonb("components").$type<Record<string, number>>(),
    eventId: uuid("event_id").references(() => events.id, { onDelete: "cascade" }),
  },
  (t) => [uniqueIndex("scores_source_kind_date_uq").on(t.dataSourceId, t.kind, t.localDate)],
);

/** User's ranking of providers when several report the same thing. Lower rank wins. */
export const sourcePriorities = pgTable(
  "source_priorities",
  {
    userId: userRef(),
    provider: text("provider").notNull(),
    rank: smallint("rank").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.provider] })],
);

/** Thresholds and zones, with history so past workouts keep the values valid on their day. */
export const athleteSettings = pgTable(
  "athlete_settings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    ftpW: real("ftp_w"),
    thresholdHrBpm: real("threshold_hr_bpm"),
    maxHrBpm: real("max_hr_bpm"),
    restingHrBpm: real("resting_hr_bpm"),
    thresholdPaceMps: real("threshold_pace_mps"),
    /** Upper bounds of each zone except the last, lowest first. Null = derived from thresholds. */
    hrZoneBoundsBpm: jsonb("hr_zone_bounds_bpm").$type<number[]>(),
    powerZoneBoundsW: jsonb("power_zone_bounds_w").$type<number[]>(),
    createdAt: tz("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("athlete_settings_user_date_uq").on(t.userId, t.effectiveFrom)],
);

/** Training load per day, recomputed from workouts: fitness (CTL), fatigue (ATL), form (TSB). */
export const dailyLoad = pgTable(
  "daily_load",
  {
    userId: userRef(),
    localDate: date("local_date", { mode: "string" }).notNull(),
    trainingStress: real("training_stress").notNull(),
    ctl: real("ctl").notNull(),
    atl: real("atl").notNull(),
    tsb: real("tsb").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.localDate] })],
);

/** Things the assistant wants to remember across chats. */
export const notes = pgTable(
  "notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [index("notes_user_updated_idx").on(t.userId, t.updatedAt)],
);

/** Every change made through the assistant, with enough detail to list and undo it. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: userRef(),
    /** OAuth client that made the change (the assistant app). */
    actor: text("actor").notNull(),
    tool: text("tool").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    action: text("action", { enum: ["create", "update", "delete"] }).notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    undoneAt: tz("undone_at"),
    at: tz("at").notNull().defaultNow(),
  },
  (t) => [index("audit_log_user_at_idx").on(t.userId, t.at)],
);
