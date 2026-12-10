import type { ConsentCategory, MetricType } from "@supabody/shared";

/** Which consent a stored record needs. Records without consent are not stored. */
export const METRIC_CONSENT: Record<MetricType["category"], ConsentCategory> = {
  heart: "health_metrics",
  blood_respiratory: "health_metrics",
  fitness: "health_metrics",
  activity: "health_metrics",
  stress: "health_metrics",
  environment: "health_metrics",
  sleep: "sleep",
  body: "body",
  clinical: "clinical_readings",
  wellbeing: "health_metrics",
};
