import type { ExerciseCredit, ExerciseMedia } from "@supabody/shared";
import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The shipped exercise library (data/exercises), mirrored here at startup by db/migrate.ts so SQL
 * queries and exports can name exercises. Reference data, not user data: the files are the source
 * of truth and the server reads them into memory for search (src/exercises/library.ts).
 */
export const exercises = pgTable(
  "exercises",
  {
    /** The library id, e.g. "Barbell_Bench_Press_-_Medium_Grip" (core) or "wger_331". */
    id: text("id").primaryKey(),
    source: text("source", { enum: ["core", "wger"] }).notNull(),
    name: text("name").notNull(),
    aliases: text("aliases").array().notNull(),
    primaryMuscles: text("primary_muscles").array().notNull(),
    secondaryMuscles: text("secondary_muscles").array().notNull(),
    muscleGroup: text("muscle_group").notNull(),
    equipment: text("equipment"),
    category: text("category").notNull(),
    level: text("level"),
    force: text("force"),
    mechanic: text("mechanic"),
    trackingType: text("tracking_type").notNull(),
    instructions: text("instructions").array().notNull(),
    /** Licence, authors, source and changes of the text and data. */
    credit: jsonb("credit").$type<ExerciseCredit>().notNull(),
    media: jsonb("media").$type<ExerciseMedia[]>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("exercises_muscle_group_idx").on(t.muscleGroup)],
);
