import { date, pgTable, smallint, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.js";

/**
 * The share of active energy (energy burned in exercise) that counts against
 * calorie intake, with history so earlier days keep the share that applied then.
 * No row means 100 %. It never changes a calorie target.
 */
export const activityCredit = pgTable(
  "activity_credit",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    /** Whole per cent, 0 to 100. */
    percent: smallint("percent").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("activity_credit_user_date_uq").on(t.userId, t.effectiveFrom)],
);
