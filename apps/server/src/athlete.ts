import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { readProfile } from "./api/profile.js";
import type { Db } from "./db/client.js";
import { athleteSettings } from "./db/schema/index.js";
import { recomputeDailyLoad, recomputeWorkoutMetrics, thresholdsOn } from "./ingest/writer.js";
import { hrZoneBounds, powerZoneBounds } from "./metrics/workout.js";

const ascending = (values: number[]) => values.every((value, index) => index === 0 || value > values[index - 1]!);

export const athleteSettingsInput = z.object({
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Local date (YYYY-MM-DD) from which these values apply. Use the date of the test or change, not today, when it lies in the past."),
  ftpW: z.number().positive().max(700).nullable().optional().describe("Functional threshold power in watts"),
  thresholdHrBpm: z.number().min(80).max(230).nullable().optional().describe("Lactate-threshold heart rate in beats per minute"),
  maxHrBpm: z.number().min(100).max(240).nullable().optional().describe("Maximum heart rate in beats per minute"),
  restingHrBpm: z.number().min(25).max(120).nullable().optional().describe("Resting heart rate in beats per minute"),
  thresholdPaceMps: z.number().positive().max(8).nullable().optional().describe("Threshold running speed in metres per second"),
  hrZoneBoundsBpm: z.array(z.number().positive()).min(1).max(9).refine(ascending, "Must ascend").nullable().optional()
    .describe("Custom heart-rate zones: upper limit of every zone except the last, ascending. Null to derive zones from threshold heart rate."),
  powerZoneBoundsW: z.array(z.number().positive()).min(1).max(9).refine(ascending, "Must ascend").nullable().optional()
    .describe("Custom power zones: upper limit of every zone except the last, ascending. Null to derive zones from FTP."),
});
export type AthleteSettingsInput = z.infer<typeof athleteSettingsInput>;

const FIELDS = ["ftpW", "thresholdHrBpm", "maxHrBpm", "restingHrBpm", "thresholdPaceMps", "hrZoneBoundsBpm", "powerZoneBoundsW"] as const;

export async function getAthleteSettings(db: Db, userId: string, localDate: string) {
  const thresholds = await thresholdsOn(db, userId, localDate);
  const history = await db.select().from(athleteSettings).where(eq(athleteSettings.userId, userId)).orderBy(desc(athleteSettings.effectiveFrom));
  const current = history.find((row) => row.effectiveFrom <= localDate) ?? history.at(-1);
  return {
    current: {
      ...thresholds,
      thresholdPaceMps: current?.thresholdPaceMps ?? null,
      effectiveFrom: current?.effectiveFrom ?? null,
      /** Zones in use, whether custom or derived from the thresholds. */
      hrZoneUpperBoundsBpm: hrZoneBounds(thresholds),
      powerZoneUpperBoundsW: powerZoneBounds(thresholds),
    },
    history: history.map((row) => ({
      effectiveFrom: row.effectiveFrom,
      ...Object.fromEntries(FIELDS.map((field) => [field, row[field]])),
    })),
  };
}

/**
 * Records thresholds from a date. Values not given carry over from the entry in
 * force before that date. Workouts from that date on are re-scored and training
 * load is rebuilt. Returns the stored row and the previous row for that date.
 */
export async function setAthleteSettings(db: Db, userId: string, input: AthleteSettingsInput) {
  const rows = await db.select().from(athleteSettings).where(eq(athleteSettings.userId, userId)).orderBy(athleteSettings.effectiveFrom);
  const sameDay = rows.find((row) => row.effectiveFrom === input.effectiveFrom) ?? null;
  const inherited = sameDay ?? rows.findLast((row) => row.effectiveFrom < input.effectiveFrom);
  const values = Object.fromEntries(FIELDS.map((field) => [field, input[field] !== undefined ? input[field] : (inherited?.[field] ?? null)])) as {
    [K in (typeof FIELDS)[number]]: (typeof athleteSettings.$inferInsert)[K];
  };
  const [stored] = await db
    .insert(athleteSettings)
    .values({ userId, effectiveFrom: input.effectiveFrom, ...values })
    .onConflictDoUpdate({ target: [athleteSettings.userId, athleteSettings.effectiveFrom], set: values })
    .returning();
  await rescore(db, userId, input.effectiveFrom);
  return { stored: stored!, previous: sameDay };
}

export async function deleteAthleteSettings(db: Db, userId: string, id: string, effectiveFrom: string) {
  await db.delete(athleteSettings).where(eq(athleteSettings.id, id));
  await rescore(db, userId, effectiveFrom);
}

async function rescore(db: Db, userId: string, fromLocalDate: string) {
  // The earliest entry also applies to all earlier workouts, so a change to it re-scores everything.
  const [earliest] = await db.select({ date: athleteSettings.effectiveFrom }).from(athleteSettings).where(eq(athleteSettings.userId, userId)).orderBy(athleteSettings.effectiveFrom).limit(1);
  await recomputeWorkoutMetrics(db, userId, !earliest || earliest.date >= fromLocalDate ? undefined : fromLocalDate);
  await recomputeDailyLoad(db, userId, (await readProfile(db, userId)).timeZone);
}
