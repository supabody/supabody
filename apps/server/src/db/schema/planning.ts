import { sql } from "drizzle-orm";
import type { StepTarget, StrengthPrescription, WorkoutStep } from "@supabody/shared";
import { boolean, date, doublePrecision, index, integer, jsonb, pgTable, primaryKey, real, smallint, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { events } from "./data.js";

const tz = (name: string) => timestamp(name, { withTimezone: true });
const userRef = () =>
  uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });

/** What the user is training for: a dated event such as a race, or an open goal without a date. */
export const COURSE_SURFACES = ["road", "trail", "track", "mixed"] as const;
export const COURSE_PROFILES = ["flat", "rolling", "hilly", "mountainous"] as const;

export const goals = pgTable(
  "goals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    kind: text("kind", { enum: ["event", "open"] }).notNull(),
    name: text("name").notNull(),
    /** Local date of the event; null for an open goal without a deadline. */
    eventDate: date("event_date", { mode: "string" }),
    sport: text("sport"),
    distanceM: doublePrecision("distance_m"),
    /** A = the main event of the season, B = important, C = training race. */
    priority: text("priority", { enum: ["A", "B", "C"] }),
    targetTimeS: integer("target_time_s"),
    /** The course of an event: surface, how hilly, and total climb in metres. */
    courseSurface: text("course_surface", { enum: COURSE_SURFACES }),
    courseProfile: text("course_profile", { enum: COURSE_PROFILES }),
    elevationGainM: integer("elevation_gain_m"),
    description: text("description"),
    status: text("status", { enum: ["active", "achieved", "abandoned"] }).notNull().default("active"),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [index("goals_user_date_idx").on(t.userId, t.eventDate)],
);

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface PlanWeekTarget {
  /** Monday of the week. */
  weekStart: string;
  phase: "build" | "recovery" | "taper" | "race";
  load: number;
  hours: number;
  /** Running distance to aim for in metres, for running goals. */
  distanceM?: number | undefined;
  /** The week's long run in metres, for running goals. */
  longRunM?: number | undefined;
}

/** When the user can train: the days of a usual week, how long on each, and the day for the long session. */
export const trainingAvailability = pgTable("training_availability", {
  userId: userRef().primaryKey(),
  /** Days the user can train, with the most minutes that day (null = no particular limit). Days left out are rest days. */
  days: jsonb("days").$type<Array<{ day: Weekday; maxMinutes: number | null }>>().notNull(),
  longSessionDay: text("long_session_day", { enum: WEEKDAYS }),
  /** Hours a week in all, when the user gave a total. */
  weeklyHours: real("weekly_hours"),
  notes: text("notes"),
  updatedAt: tz("updated_at").notNull().defaultNow(),
});

/**
 * What the user told their assistant about themselves as an athlete, kept so
 * any assistant can plan from it later: experience, injury history, a current
 * race time they believe in, and how they like to train. Every field is
 * optional; the assistant asks and the user may decline.
 */
export const TRAINING_EXPERIENCE = ["beginner", "intermediate", "advanced", "competitive"] as const;
export const INJURY_HISTORY = ["rarely", "occasional_or_past", "frequent_or_recent", "prefer_not_to_say"] as const;
export const VOLUME_PREFERENCE = ["steady", "moderate", "ambitious"] as const;
export const INTENSITY_PREFERENCE = ["comfortable", "balanced", "challenging"] as const;
export const TRAINING_EXTRAS = ["strength", "mobility", "injury_prevention", "nutrition", "sleep"] as const;
export interface TrainingProfile {
  experience?: (typeof TRAINING_EXPERIENCE)[number] | undefined;
  injuryHistory?: (typeof INJURY_HISTORY)[number] | undefined;
  /** A race time the user believes reflects their fitness now; not a personal best from years ago. */
  currentRace?: { distanceM: number; timeS: number; date?: string | undefined } | undefined;
  runsPerWeek?: number | undefined;
  volume?: (typeof VOLUME_PREFERENCE)[number] | undefined;
  intensity?: (typeof INTENSITY_PREFERENCE)[number] | undefined;
  extras?: Array<(typeof TRAINING_EXTRAS)[number]> | undefined;
  notes?: string | undefined;
}

export const trainingProfiles = pgTable("training_profiles", {
  userId: userRef().primaryKey(),
  profile: jsonb("profile").$type<TrainingProfile>().notNull(),
  updatedAt: tz("updated_at").notNull().defaultNow(),
});

/** A block of training that groups planned workouts, usually towards one goal. */
export const trainingPlans = pgTable(
  "training_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    name: text("name").notNull(),
    goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    status: text("status", { enum: ["active", "completed", "archived"] }).notNull().default("active"),
    /** The assistant's own notes on the plan: phases, rules, what to adjust. */
    notes: text("notes"),
    /** Load to aim for each week (from generate_plan_targets, possibly adjusted); null when none were set. */
    weeklyTargets: jsonb("weekly_targets").$type<PlanWeekTarget[]>(),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [index("training_plans_user_dates_idx").on(t.userId, t.startDate)],
);

/** A structured workout that can be scheduled many times. */
export const workoutTemplates = pgTable(
  "workout_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    name: text("name").notNull(),
    description: text("description"),
    sport: text("sport").notNull(),
    subSport: text("sub_sport").notNull().default("generic"),
    environment: text("environment", { enum: ["indoor", "outdoor"] }),
    /** Given by the assistant; null = derived from the steps when read. */
    estimatedDurationS: integer("estimated_duration_s"),
    estimatedDistanceM: doublePrecision("estimated_distance_m"),
    estimatedLoad: real("estimated_load"),
    /**
     * A strength workout set by set (packages/shared/src/strength-plan.ts). The same workout is also
     * written as blocks and steps, so devices, totals and checks need nothing else.
     */
    strength: jsonb("strength").$type<StrengthPrescription>(),
    /** False for a one-off written inline with a planned workout; those are not listed for reuse. */
    inLibrary: boolean("in_library").notNull().default(true),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [index("workout_templates_user_idx").on(t.userId, t.inLibrary)],
);

export const workoutTemplateBlocks = pgTable(
  "workout_template_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    templateId: uuid("template_id")
      .notNull()
      .references(() => workoutTemplates.id, { onDelete: "cascade" }),
    index: smallint("index").notNull(),
    name: text("name"),
    repeatCount: smallint("repeat_count").notNull().default(1),
  },
  (t) => [uniqueIndex("workout_template_blocks_order_uq").on(t.templateId, t.index)],
);

export const workoutTemplateSteps = pgTable(
  "workout_template_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    blockId: uuid("block_id")
      .notNull()
      .references(() => workoutTemplateBlocks.id, { onDelete: "cascade" }),
    index: smallint("index").notNull(),
    name: text("name"),
    intensity: text("intensity", { enum: ["warmup", "active", "recovery", "rest", "cooldown"] }).notNull().default("active"),
    /** What ends the step. */
    endType: text("end_type", { enum: ["time", "distance", "lap_button", "open", "reps"] }).notNull(),
    /** Seconds, metres or repetitions; null for lap_button and open. */
    endValue: doublePrecision("end_value"),
    estimatedSeconds: real("estimated_seconds"),
    /** Targets with low/high, the main one first. */
    targets: jsonb("targets").$type<StepTarget[]>().notNull().default([]),
    notes: text("notes"),
    swim: jsonb("swim").$type<NonNullable<WorkoutStep["swim"]>>(),
    strength: jsonb("strength").$type<NonNullable<WorkoutStep["strength"]>>(),
  },
  (t) => [uniqueIndex("workout_template_steps_order_uq").on(t.blockId, t.index)],
);

/**
 * A ready-made strength program the user follows (packages/shared/src/programs.ts). Its sessions
 * are written as planned workouts (source "program") a few weeks ahead; the hourly job keeps
 * the window moving and never puts a session on a day that already has a strength workout.
 */
export const programEnrollments = pgTable(
  "program_enrollments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    programId: text("program_id").notNull(),
    startDate: date("start_date", { mode: "string" }).notNull(),
    /** ISO weekdays, 1 = Monday … 7 = Sunday, one per session of a week. */
    weekdays: smallint("weekdays").array().notNull(),
    status: text("status", { enum: ["active", "stopped", "finished"] }).notNull().default("active"),
    stoppedAt: tz("stopped_at"),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("program_enrollments_user_idx").on(t.userId, t.status),
    uniqueIndex("program_enrollments_active_uq").on(t.userId).where(sql`${t.status} = 'active'`),
  ],
);

/** A workout scheduled on a local date: a template, or just a description. */
export const plannedWorkouts = pgTable(
  "planned_workouts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: userRef(),
    planId: uuid("plan_id").references(() => trainingPlans.id, { onDelete: "set null" }),
    templateId: uuid("template_id").references(() => workoutTemplates.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    /** Free text for an unstructured workout, or extra instructions for a structured one. */
    description: text("description"),
    sport: text("sport").notNull(),
    subSport: text("sub_sport").notNull().default("generic"),
    scheduledDate: date("scheduled_date", { mode: "string" }).notNull(),
    /** Local wall-clock time "HH:MM"; null when the time of day is open. */
    timeOfDay: text("time_of_day"),
    /** Planned totals given by the assistant; null = taken from the template. */
    plannedDurationS: integer("planned_duration_s"),
    plannedDistanceM: doublePrecision("planned_distance_m"),
    plannedLoad: real("planned_load"),
    status: text("status", { enum: ["planned", "completed", "skipped", "missed"] }).notNull().default("planned"),
    statusNote: text("status_note"),
    /** The completed workout this was matched to. */
    completedEventId: uuid("completed_event_id").references(() => events.id, { onDelete: "set null" }),
    /** auto = found by date and sport; manual = set by the assistant and left alone by matching. */
    matchMethod: text("match_method", { enum: ["auto", "manual"] }),
    /** Who wrote it: an assistant, a program, or the user in the web app. */
    source: text("source", { enum: ["assistant", "program", "web"] }).notNull().default("assistant"),
    /** The user changed it in the web app: assistants leave it alone unless asked to override. */
    userModified: boolean("user_modified").notNull().default(false),
    /** Goes up with every change to what the workout is, when and its status; edits name the version they read. */
    version: integer("version").notNull().default(1),
    /** The program and session (0-based) this day was written from. */
    programEnrollmentId: uuid("program_enrollment_id").references(() => programEnrollments.id, { onDelete: "set null" }),
    programSession: smallint("program_session"),
    createdAt: tz("created_at").notNull().defaultNow(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("planned_workouts_user_date_idx").on(t.userId, t.scheduledDate),
    index("planned_workouts_event_idx").on(t.completedEventId),
    uniqueIndex("planned_workouts_program_session_uq").on(t.programEnrollmentId, t.programSession),
  ],
);

/**
 * Where a planned workout was sent. The row outlives the planned workout (no
 * foreign key) so a deleted workout can still be removed from the provider.
 */
export const plannedWorkoutPushes = pgTable(
  "planned_workout_pushes",
  {
    plannedWorkoutId: uuid("planned_workout_id").notNull(),
    provider: text("provider").notNull(),
    userId: userRef(),
    /** The provider's id for the calendar entry; null until the first successful push. */
    externalId: text("external_id"),
    /** pushed = in step with the provider; failed = last attempt failed; remove = to be deleted there. */
    state: text("state", { enum: ["pushed", "failed", "remove"] }).notNull(),
    pushedAt: tz("pushed_at"),
    /** Hash of what was sent, so unchanged workouts are not sent again. */
    contentHash: text("content_hash"),
    /** What the provider could not represent and how it was sent instead. */
    warnings: jsonb("warnings").$type<string[]>().notNull().default([]),
    error: text("error"),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.plannedWorkoutId, t.provider] }), index("planned_workout_pushes_user_idx").on(t.userId, t.provider)],
);

/** Whether planned workouts are sent to a connected provider. Off until the user asks for it. */
export const workoutPushSettings = pgTable(
  "workout_push_settings",
  {
    userId: userRef(),
    provider: text("provider").notNull(),
    enabled: boolean("enabled").notNull(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.provider] })],
);

/** When each assistant last checked in, so the next check-in reports only what is new. */
export const assistantCheckIns = pgTable(
  "assistant_check_ins",
  {
    userId: userRef(),
    /** OAuth client id of the assistant. */
    clientId: text("client_id").notNull(),
    lastCheckInAt: tz("last_check_in_at").notNull(),
    updatedAt: tz("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId] })],
);
