import { z } from "zod";

/**
 * Health data is special-category data under GDPR Art. 9, so consent is recorded
 * explicitly per data category. Provider connections record their own consent.
 */
export const consentCategorySchema = z.enum([
  "activity",
  "health_metrics",
  "sleep",
  "body",
  "nutrition",
  "reproductive_health",
  "clinical_readings",
  "assistant_access",
]);
export type ConsentCategory = z.infer<typeof consentCategorySchema>;

export const consentSchema = z.object({
  category: consentCategorySchema,
  granted: z.boolean(),
  policyVersion: z.string().min(1),
  decidedAt: z.iso.datetime(),
});
export type Consent = z.infer<typeof consentSchema>;

export const consentUpdateSchema = z.object({
  category: consentCategorySchema,
  granted: z.boolean(),
});
export type ConsentUpdate = z.infer<typeof consentUpdateSchema>;

/** Bumped whenever the privacy policy text changes in a way that needs fresh consent. */
export const CURRENT_POLICY_VERSION = "2026-12-draft";
