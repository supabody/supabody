import { boolean, date, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { connections } from "./data.js";

const tz = (name: string) => timestamp(name, { withTimezone: true });
const userRef = () =>
  uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });

/**
 * The sync token of a user's Apple Health connection (the iPhone Shortcut route) and
 * what the user switched on for it. One per connection; it goes when the connection goes.
 * The token itself is never stored: only its SHA-256 hash, which is what requests are looked up by.
 */
export const appleHealthLinks = pgTable("apple_health_links", {
  connectionId: uuid("connection_id")
    .primaryKey()
    .references(() => connections.id, { onDelete: "cascade" }),
  userId: userRef().unique(),
  tokenHash: text("token_hash").notNull().unique(),
  tokenCreatedAt: tz("token_created_at").notNull().defaultNow(),
  /** Written at most once an hour. */
  lastUsedAt: tz("last_used_at"),
  /** 90 days after the last use, and never later than a year after the token was created. */
  expiresAt: tz("expires_at").notNull(),
  /** Whether the Shortcut may fetch daily nutrition totals to write into Apple Health. Off until the user switches it on. */
  sendNutrition: boolean("send_nutrition").notNull().default(false),
  includeWater: boolean("include_water").notNull().default(false),
  /** First local date whose totals are offered. */
  nutritionFrom: date("nutrition_from", { mode: "string" }),
  /** While set and in the future, a Shortcut run is fetching totals; a second run is turned away. */
  leaseUntil: tz("lease_until"),
});

/**
 * What the Shortcut confirmed it wrote into Apple Health, per local date. Apple Health can
 * only be added to, so this record is how a day that grew later is topped up with the
 * difference instead of being sent again. Rows are kept for eight days.
 */
export const appleHealthSentDays = pgTable(
  "apple_health_sent_days",
  {
    userId: userRef(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    localDate: date("local_date", { mode: "string" }).notNull(),
    /** Totals Apple Health holds from Supabody for the day; null until the first entry is confirmed. */
    sentValues: jsonb("sent_values").$type<Record<string, number>>(),
    topUps: integer("top_ups").notNull().default(0),
    /** Times the open entry was offered without being confirmed. */
    offers: integer("offers").notNull().default(0),
    /** Notices already shown for the day, so each is shown once. */
    notified: jsonb("notified").$type<Record<string, string | number | boolean>>().notNull().default({}),
    firstSentAt: tz("first_sent_at"),
    lastSentAt: tz("last_sent_at"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.localDate] })],
);
