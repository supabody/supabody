import { boolean, date, doublePrecision, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.js";

/** Static user data: the only data editable from the web and mobile apps. */
export const profiles = pgTable("profiles", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  displayName: text("display_name"),
  birthDate: date("birth_date", { mode: "string" }),
  sex: text("sex", { enum: ["female", "male", "intersex"] }),
  gender: text("gender"),
  city: text("city"),
  country: text("country"),
  timeZone: text("time_zone").notNull().default("UTC"),
  unitSystem: text("unit_system", { enum: ["metric", "imperial"] }).notNull().default("metric"),
  /** Units for body weight and tape measurements; null follows unitSystem. */
  weightUnit: text("weight_unit", { enum: ["kg", "lb"] }),
  lengthUnit: text("length_unit", { enum: ["cm", "in"] }),
  /** Smallest weight change for planned strength sets, in kg; null = 2.5 kg, or 5 lb for those who weigh in pounds. */
  weightStepKg: doublePrecision("weight_step_kg"),
  /** Alcohol is stored either way; this only decides whether it is shown. */
  alcoholTracking: boolean("alcohol_tracking").notNull().default(false),
  alcoholUnit: text("alcohol_unit", { enum: ["us", "uk"] }).notNull().default("us"),
  /** In-chat widgets: shown with tool results, and whether they open with details shown. */
  widgetsEnabled: boolean("widgets_enabled").notNull().default(true),
  widgetsExpanded: boolean("widgets_expanded").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Append-only consent log. The current state of a category is its latest row;
 * earlier rows are kept as evidence of what was agreed to and when.
 */
export const consentEvents = pgTable(
  "consent_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    category: text("category").notNull(),
    granted: boolean("granted").notNull(),
    policyVersion: text("policy_version").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("consent_events_user_category_idx").on(table.userId, table.category, table.decidedAt)],
);
