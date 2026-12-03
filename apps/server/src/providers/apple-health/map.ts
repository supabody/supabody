import { type ConsentCategory, type MetricCode, metricByCode } from "@dynadash/shared";
import { z } from "zod";
import type { CanonicalDailyValue } from "../../ingest/canonical.js";
import { addDays, localDateInZone } from "../../ingest/time.js";

/**
 * What the iPhone Shortcut sends from Apple Health, and how it becomes canonical
 * records. Everything here is pure, so the rules are tested without a database.
 *
 * The Shortcut sends one total or reading per local day:
 *   { "tz": "Europe/Helsinki", "days": [{ "date": "2026-12-02", "active_kcal": 412, "weight_kg": "70,4" }] }
 *
 * - A day's value replaces what Apple Health sent for that day before; sending again changes nothing.
 * - Zero is ignored: a Shortcut reads 0 both for a day without data and for a read Apple Health
 *   refused, so zero is no evidence of anything (missing is not zero).
 * - Only today and the six days before are taken; other days are skipped, not refused.
 */

/** Days accepted: today and this many days before it. */
export const HEALTH_WINDOW_DAYS = 7;
/** Most days one request may carry. */
export const HEALTH_MAX_DAYS = 8;

interface HealthField {
  /** Key in the Shortcut's day object; the unit is part of the name. */
  key: string;
  metric: MetricCode;
  /** total = the day's sum; reading = the day's (latest) reading. */
  kind: "total" | "reading";
  /** Values outside these are skipped as implausible. */
  min: number;
  max: number;
  decimals: number;
}

export const HEALTH_FIELDS = [
  { key: "active_kcal", metric: "active_energy", kind: "total", min: 1, max: 10_000, decimals: 0 },
  { key: "resting_kcal", metric: "basal_energy", kind: "total", min: 1, max: 10_000, decimals: 0 },
  { key: "steps", metric: "steps", kind: "total", min: 1, max: 200_000, decimals: 0 },
  { key: "weight_kg", metric: "weight", kind: "reading", min: 20, max: 400, decimals: 2 },
  { key: "body_fat_pct", metric: "body_fat_percentage", kind: "reading", min: 2, max: 75, decimals: 1 },
  { key: "resting_hr", metric: "resting_heart_rate", kind: "reading", min: 20, max: 200, decimals: 0 },
] as const satisfies readonly HealthField[];

export type HealthFieldKey = (typeof HEALTH_FIELDS)[number]["key"];

/** The storage consent a field needs, as the writer decides it from the metric's category. */
export function fieldConsent(field: HealthField): ConsentCategory {
  return metricByCode(field.metric)!.category === "body" ? "body" : "health_metrics";
}

export function isCalendarDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const probe = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(probe.getTime()) && probe.toISOString().slice(0, 10) === text;
}

export function isTimeZone(text: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: text });
    return true;
  } catch {
    return false;
  }
}

/**
 * A figure as a Shortcut may send it: a JSON number, or text when the Text action quoted it.
 * Text may use a decimal comma ("70,4"), which is what an iPhone set to most European regions
 * writes; empty text means the phone had no value. Text with a thousands separator ("1,234") cannot be told from a decimal and is refused.
 */
const figure = z.unknown().transform((value, context): number | null => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  // A Shortcut variable that holds nothing arrives as empty text: the same as leaving the field out.
  if (value === null || (typeof value === "string" && value.trim() === "")) return null;
  if (typeof value === "string" && value.length <= 20 && /^(\d+(\.\d+)?|\d+,\d{1,2})$/.test(value.trim())) return Number(value.trim().replace(",", "."));
  context.addIssue({ code: "custom", message: "must be a plain number, 0 or more, such as 1234 or 70.4, without a thousands separator" });
  return z.NEVER;
});

const daySchema = z.strictObject({
  date: z.string().trim().refine(isCalendarDate, "must be a date like 2026-12-02"),
  ...(Object.fromEntries(HEALTH_FIELDS.map((field) => [field.key, figure.optional()])) as Record<HealthFieldKey, z.ZodOptional<typeof figure>>),
});

export const healthBodySchema = z.strictObject({
  /** The phone's IANA zone. One that is not recognised is ignored, not refused. */
  tz: z.string().max(64).nullish(),
  days: z.array(daySchema).min(1, "must hold at least one day").max(HEALTH_MAX_DAYS, `must hold at most ${HEALTH_MAX_DAYS} days`),
});
export type HealthBody = z.infer<typeof healthBodySchema>;

/** One sentence about the first thing wrong with a body, short enough for a Shortcut alert. */
export function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0]!;
  const where = issue.path.map((part, index) => (typeof part === "number" ? `[${part}]` : index ? `.${String(part)}` : String(part))).join("");
  if (issue.code === "unrecognized_keys") return `${where ? `${where} has` : "The body has"} a field Dynadash does not know: ${issue.keys.join(", ")}.`;
  return where ? `${where} ${issue.message.replace(/^Invalid input.*$/, "is missing or has the wrong type")}.` : "The body must be { tz, days: [{ date, … }] }.";
}

export type SkipReason = "outside_window" | "implausible" | "not_allowed";

export interface HealthPlan {
  values: CanonicalDailyValue[];
  /** What was left out and why. Zeros are not listed: they are the Shortcut's way of saying "no data". */
  skipped: Array<{ date: string; field?: HealthFieldKey; reason: SkipReason }>;
  /** Latest date that was inside the window, or null. */
  through: string | null;
  /** The body with out-of-window days, zeros and fields the user does not allow to be stored removed. */
  kept: HealthBody;
}

/**
 * Decides what one delivery stores. "Today" is taken in the profile's zone and in the
 * phone's zone, and a date is accepted when either would: day values are keyed by the
 * date the phone reports, and a phone that is travelling must not have today refused.
 */
export function planHealthDays(body: HealthBody, context: { now: Date; profileTimeZone: string; allows: (category: ConsentCategory) => boolean }): HealthPlan {
  const zones = [context.profileTimeZone, ...(body.tz && isTimeZone(body.tz) ? [body.tz] : [])];
  const todays = zones.map((zone) => localDateInZone(context.now, zone)).sort();
  const newest = todays.at(-1)!;
  const oldest = addDays(todays[0]!, -(HEALTH_WINDOW_DAYS - 1));

  // A date sent twice keeps the last value of each field.
  const byDate = new Map<string, Partial<Record<HealthFieldKey, number>>>();
  for (const day of body.days) {
    const merged = byDate.get(day.date) ?? {};
    for (const field of HEALTH_FIELDS) {
      const value = day[field.key];
      if (value !== null && value !== undefined) merged[field.key] = value;
    }
    byDate.set(day.date, merged);
  }

  const plan: HealthPlan = { values: [], skipped: [], through: null, kept: { tz: body.tz ?? null, days: [] } };
  for (const date of [...byDate.keys()].sort()) {
    if (date > newest || date < oldest) {
      plan.skipped.push({ date, reason: "outside_window" });
      continue;
    }
    plan.through = date;
    const kept: HealthBody["days"][number] = { date };
    for (const field of HEALTH_FIELDS) {
      const raw = byDate.get(date)![field.key];
      if (raw === undefined) continue;
      const value = Number(raw.toFixed(field.decimals));
      if (value === 0) continue;
      if (value < field.min || value > field.max) {
        plan.skipped.push({ date, field: field.key, reason: "implausible" });
        continue;
      }
      if (!context.allows(fieldConsent(field))) {
        plan.skipped.push({ date, field: field.key, reason: "not_allowed" });
        continue;
      }
      kept[field.key] = value;
      plan.values.push(field.kind === "total" ? { metric: field.metric, localDate: date, sum: value } : { metric: field.metric, localDate: date, avg: value, min: value, max: value, last: value });
    }
    if (Object.keys(kept).length > 1) plan.kept.days.push(kept);
  }
  return plan;
}

/**
 * What is stored as received (raw_payloads) for one delivery: the body, already without
 * anything the user does not allow to be stored, and when it arrived, so it can be mapped
 * again later with the same window.
 */
export const healthEnvelopeSchema = z.object({
  receivedAt: z.iso.datetime(),
  timeZone: z.string(),
  /** Values left out because their kind of data is switched off. A count only. */
  withheld: z.number().int().min(0),
  /** May hold no days at all: everything sent was outside the window, zero or not allowed. */
  body: healthBodySchema.extend({ days: z.array(daySchema) }),
});
export type HealthEnvelope = z.infer<typeof healthEnvelopeSchema>;

const CONSENT_LABEL: Partial<Record<ConsentCategory, string>> = { body: "body measurements", health_metrics: "health metrics" };

/** The line a Shortcut shows after a sync started by hand. */
export function healthSyncMessage(plan: HealthPlan): string {
  const days = new Set(plan.values.map((value) => value.localDate)).size;
  const parts = [plan.values.length ? `Dynadash stored ${plan.values.length} ${plan.values.length === 1 ? "value" : "values"} for ${days} ${days === 1 ? "day" : "days"}.` : "Dynadash stored nothing new."];
  const refused = plan.skipped.filter((skip) => skip.reason === "not_allowed");
  if (refused.length) {
    const kinds = [...new Set(refused.map((skip) => CONSENT_LABEL[fieldConsent(HEALTH_FIELDS.find((field) => field.key === skip.field)!)]))].join(" and ");
    parts.push(`Storing ${kinds} is switched off in Dynadash under Settings → Privacy and data.`);
  }
  if (plan.skipped.some((skip) => skip.reason === "outside_window")) parts.push(`Only today and the ${HEALTH_WINDOW_DAYS - 1} days before are taken.`);
  if (plan.skipped.some((skip) => skip.reason === "implausible")) parts.push("Some values looked wrong and were left out.");
  return parts.join(" ");
}
