import { type ConsentCategory, METRIC_TYPES } from "@supabody/shared";
import { and, eq, inArray, like, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  appleHealthSentDays, auditLog, dailyAggregates, dailyLoad, events, mealImports, nutritionGoals, plannedMeals, rawPayloads, samples, savedMeals, scores,
  strengthSessions, userFoods,
} from "../db/schema/index.js";
import { rawKindCategories } from "../providers/registry.js";
import { METRIC_CONSENT } from "./metric-consent.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The categories whose data can be erased: every consent category except assistant access, which holds no data. */
export type DataCategory = Exclude<ConsentCategory, "assistant_access">;

/** Event categories (records with a start and an end) that belong to each consent category. */
const EVENT_CATEGORIES: Record<DataCategory, Array<(typeof events.$inferSelect)["category"]>> = {
  activity: ["workout"],
  health_metrics: [],
  sleep: ["sleep"],
  body: [],
  nutrition: ["meal", "hydration"],
  reproductive_health: ["menstrual_cycle"],
  clinical_readings: [],
};

/** Audit entries keep copies of the values an assistant changed, so they go with the data. */
const AUDIT_ENTITIES: Record<DataCategory, string[]> = {
  activity: ["activity", "strength"],
  health_metrics: [],
  sleep: [],
  body: [],
  nutrition: ["meal", "water", "planned_meal", "planned_meal_batch", "meal_import", "saved_meal", "custom_food", "nutrition_goals"],
  reproductive_health: [],
  clinical_readings: [],
};

/** Scores follow the writer's rule: sleep scores need sleep consent, every other score health metrics. */
const SLEEP_SCORE = "sleep" as const;

const metricsOf = (category: DataCategory) => METRIC_TYPES.filter((type) => METRIC_CONSENT[type.category] === category);

/**
 * Deletes everything Supabody holds in one consent category for one user, because the user
 * withdrew that consent (GDPR Art. 17(1)(b)). Covers the records from every source, their
 * details (by cascade), the audit copies of assistant changes, and the raw payloads that can
 * hold the category, including uploaded files for activities. Training plans, goals and
 * settings are not health records and stay. Runs inside the caller's transaction, so the
 * consent change and the deletion succeed or fail together.
 */
export async function eraseCategory(tx: Tx, userId: string, category: DataCategory): Promise<void> {
  const eventCategories = EVENT_CATEGORIES[category];
  if (eventCategories.length) await tx.delete(events).where(and(eq(events.userId, userId), inArray(events.category, eventCategories)));

  const metrics = metricsOf(category);
  if (metrics.length) {
    const ids = metrics.map((type) => type.id);
    await tx.delete(samples).where(and(eq(samples.userId, userId), inArray(samples.metricId, ids)));
    await tx.delete(dailyAggregates).where(and(eq(dailyAggregates.userId, userId), inArray(dailyAggregates.metricId, ids)));
    // Measurements logged through the assistant are audited as "<metric>@<time>".
    await tx.delete(auditLog).where(and(eq(auditLog.userId, userId), eq(auditLog.entityType, "measurement"), or(...metrics.map((type) => like(auditLog.entityId, `${type.code}@%`)))));
  }

  if (category === "sleep") await tx.delete(scores).where(and(eq(scores.userId, userId), eq(scores.kind, SLEEP_SCORE)));
  if (category === "health_metrics") await tx.delete(scores).where(and(eq(scores.userId, userId), inArray(scores.kind, ["readiness", "recovery", "strain", "stress", "body_battery", "activity"])));

  if (category === "activity") {
    await tx.delete(strengthSessions).where(eq(strengthSessions.userId, userId));
    // Training load is computed from workouts alone.
    await tx.delete(dailyLoad).where(eq(dailyLoad.userId, userId));
  }

  if (category === "nutrition") {
    await tx.delete(plannedMeals).where(eq(plannedMeals.userId, userId));
    await tx.delete(savedMeals).where(eq(savedMeals.userId, userId));
    await tx.delete(userFoods).where(eq(userFoods.userId, userId));
    await tx.delete(nutritionGoals).where(eq(nutritionGoals.userId, userId));
    await tx.delete(mealImports).where(eq(mealImports.userId, userId));
    await tx.delete(appleHealthSentDays).where(eq(appleHealthSentDays.userId, userId));
  }

  const entities = AUDIT_ENTITIES[category];
  if (entities.length) await tx.delete(auditLog).where(and(eq(auditLog.userId, userId), inArray(auditLog.entityType, entities)));

  // Raw payloads of a kind that can hold this category, and of kinds no adapter describes.
  const stored = await tx.selectDistinct({ provider: rawPayloads.provider, kind: rawPayloads.kind }).from(rawPayloads).where(eq(rawPayloads.userId, userId));
  const holding = stored.filter(({ provider, kind }) => rawKindCategories(provider, kind)?.includes(category) ?? true);
  for (const { provider, kind } of holding) {
    await tx.delete(rawPayloads).where(and(eq(rawPayloads.userId, userId), eq(rawPayloads.provider, provider), eq(rawPayloads.kind, kind)));
  }
}

export const isDataCategory = (category: ConsentCategory): category is DataCategory => category !== "assistant_access";
