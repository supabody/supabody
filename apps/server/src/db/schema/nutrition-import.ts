import type { ImportApp } from "@dynadash/shared";
import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { events } from "./data.js";

/**
 * One import of a food diary from another app, made through an assistant in one or
 * more calls. It ties the imported meals together so the whole import can be undone
 * at once, and records which app the figures came from.
 */
export const mealImports = pgTable(
  "meal_imports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    app: text("app").$type<ImportApp>().notNull(),
    /** How many meals the import has written so far. */
    meals: integer("meals").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when the import was undone: its meals are deleted and it takes no more. */
    undoneAt: timestamp("undone_at", { withTimezone: true }),
  },
  (t) => [index("meal_imports_user_idx").on(t.userId, t.createdAt)],
);

/** Which meals an import wrote. A meal belongs to at most one import. */
export const mealImportMeals = pgTable(
  "meal_import_meals",
  {
    eventId: uuid("event_id")
      .primaryKey()
      .references(() => events.id, { onDelete: "cascade" }),
    importId: uuid("import_id")
      .notNull()
      .references(() => mealImports.id, { onDelete: "cascade" }),
  },
  (t) => [index("meal_import_meals_import_idx").on(t.importId)],
);
