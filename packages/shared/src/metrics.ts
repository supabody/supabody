/**
 * The metric catalogue: every time-series metric Supabody stores, with a stable
 * integer id, one canonical unit (UCUM-style) and how values combine over time.
 *
 * Ids are permanent: never renumber or reuse one. Ranges group categories so new
 * metrics can be added without collisions. Naming follows IEEE 1752 / Open mHealth
 * style; the id ranges follow the Open Wearables series catalogue.
 */
export type MetricKind =
  /** A reading at a moment (heart rate, weight). Days are summarised by average, min, max, last. */
  | "instant"
  /** An amount accumulated over a window (steps, energy). Days are summarised by sum. */
  | "cumulative";

export interface MetricType {
  id: number;
  code: string;
  unit: string;
  kind: MetricKind;
  category: "heart" | "blood_respiratory" | "body" | "fitness" | "activity" | "sleep" | "stress" | "environment" | "clinical" | "wellbeing";
  label: string;
}

const m = (id: number, code: string, unit: string, kind: MetricKind, category: MetricType["category"], label: string): MetricType => ({
  id, code, unit, kind, category, label,
});

export const METRIC_TYPES = [
  // 1–19 heart
  m(1, "heart_rate", "/min", "instant", "heart", "Heart rate"),
  m(2, "resting_heart_rate", "/min", "instant", "heart", "Resting heart rate"),
  m(3, "hrv_sdnn", "ms", "instant", "heart", "Heart-rate variability (SDNN)"),
  m(4, "hrv_rmssd", "ms", "instant", "heart", "Heart-rate variability (RMSSD)"),
  m(5, "walking_heart_rate", "/min", "instant", "heart", "Walking heart rate"),
  // 20–39 blood and respiratory
  m(20, "oxygen_saturation", "%", "instant", "blood_respiratory", "Blood oxygen saturation"),
  m(21, "blood_glucose", "mg/dL", "instant", "clinical", "Blood glucose"),
  m(22, "blood_pressure_systolic", "mm[Hg]", "instant", "clinical", "Systolic blood pressure"),
  m(23, "blood_pressure_diastolic", "mm[Hg]", "instant", "clinical", "Diastolic blood pressure"),
  m(24, "respiratory_rate", "/min", "instant", "blood_respiratory", "Respiratory rate"),
  // 40–59 body
  m(40, "height", "cm", "instant", "body", "Height"),
  m(41, "weight", "kg", "instant", "body", "Weight"),
  m(42, "body_fat_percentage", "%", "instant", "body", "Body fat"),
  m(43, "body_mass_index", "kg/m2", "instant", "body", "Body mass index"),
  m(44, "lean_body_mass", "kg", "instant", "body", "Lean body mass"),
  m(45, "bone_mass", "kg", "instant", "body", "Bone mass"),
  m(46, "body_water_percentage", "%", "instant", "body", "Body water"),
  m(47, "skeletal_muscle_mass", "kg", "instant", "body", "Skeletal muscle mass"),
  m(48, "body_temperature", "Cel", "instant", "body", "Body temperature"),
  m(49, "skin_temperature", "Cel", "instant", "body", "Skin temperature"),
  m(50, "skin_temperature_deviation", "Cel", "instant", "body", "Skin temperature deviation"),
  // 51–59 body: tape measurements (circumferences)
  m(51, "waist_circumference", "cm", "instant", "body", "Waist"),
  m(52, "hip_circumference", "cm", "instant", "body", "Hips"),
  m(53, "neck_circumference", "cm", "instant", "body", "Neck"),
  m(54, "chest_circumference", "cm", "instant", "body", "Chest"),
  m(55, "shoulder_circumference", "cm", "instant", "body", "Shoulders"),
  m(56, "upper_arm_circumference", "cm", "instant", "body", "Upper arm"),
  m(57, "forearm_circumference", "cm", "instant", "body", "Forearm"),
  m(58, "thigh_circumference", "cm", "instant", "body", "Thigh"),
  m(59, "calf_circumference", "cm", "instant", "body", "Calf"),
  // 60–79 fitness
  m(60, "vo2_max", "mL/kg/min", "instant", "fitness", "VO2 max"),
  m(61, "fitness_age", "a", "instant", "fitness", "Fitness age"),
  // 80–99 daily activity
  m(80, "steps", "{steps}", "cumulative", "activity", "Steps"),
  m(81, "active_energy", "kcal", "cumulative", "activity", "Active energy"),
  m(82, "basal_energy", "kcal", "cumulative", "activity", "Resting energy"),
  m(83, "total_energy", "kcal", "cumulative", "activity", "Total energy"),
  m(84, "active_time", "s", "cumulative", "activity", "Active time"),
  m(85, "moderate_intensity_time", "s", "cumulative", "activity", "Moderate-intensity time"),
  m(86, "vigorous_intensity_time", "s", "cumulative", "activity", "Vigorous-intensity time"),
  m(87, "floors_climbed", "{floors}", "cumulative", "activity", "Floors climbed"),
  m(88, "distance", "m", "cumulative", "activity", "Distance"),
  // 100–119 sleep (per-night values; sessions themselves are events)
  m(100, "sleep_duration", "s", "cumulative", "sleep", "Sleep duration"),
  // 120–139 how the user feels, as they tell their assistant (scores, see WELLBEING_SCALES)
  m(120, "sleep_quality", "{score}", "instant", "wellbeing", "Sleep quality"),
  m(121, "soreness", "{score}", "instant", "wellbeing", "Muscle soreness"),
  m(122, "perceived_stress", "{score}", "instant", "wellbeing", "Stress"),
  m(123, "mood", "{score}", "instant", "wellbeing", "Mood"),
  m(124, "motivation", "{score}", "instant", "wellbeing", "Motivation to train"),
  m(125, "illness_or_injury", "{score}", "instant", "wellbeing", "Illness or injury"),
  // 220–239 provider-specific: Garmin
  m(220, "garmin_stress_level", "{score}", "instant", "stress", "Stress level (Garmin)"),
  m(221, "garmin_body_battery", "{score}", "instant", "stress", "Body Battery (Garmin)"),
] as const satisfies readonly MetricType[];

export type MetricCode = (typeof METRIC_TYPES)[number]["code"];

const byCode = new Map<string, MetricType>(METRIC_TYPES.map((metric) => [metric.code, metric]));
const byId = new Map<number, MetricType>(METRIC_TYPES.map((metric) => [metric.id, metric]));

export function metricByCode(code: string): MetricType | undefined {
  return byCode.get(code);
}
export function metricById(id: number): MetricType | undefined {
  return byId.get(id);
}
export function metric(code: MetricCode): MetricType {
  return byCode.get(code)!;
}

/** What each score of a wellbeing metric means, lowest first. */
export const WELLBEING_SCALES: Record<string, { min: number; max: number; meaning: string }> = {
  sleep_quality: { min: 1, max: 5, meaning: "1 very poor, 2 poor, 3 okay, 4 good, 5 great" },
  soreness: { min: 1, max: 5, meaning: "1 none, 2 a little, 3 moderate, 4 very sore, 5 extremely sore" },
  perceived_stress: { min: 1, max: 5, meaning: "1 very relaxed, 2 relaxed, 3 normal, 4 stressed, 5 very stressed" },
  mood: { min: 1, max: 5, meaning: "1 very low, 2 low, 3 okay, 4 good, 5 great" },
  motivation: { min: 1, max: 5, meaning: "1 none, 2 low, 3 okay, 4 high, 5 very high" },
  illness_or_injury: { min: 0, max: 2, meaning: "0 none, 1 a minor niggle or cold, 2 ill or injured enough to change training" },
};

/** Metrics that count as clinical readings and need their own consent and MCP scope. */
export const CLINICAL_METRIC_CODES: ReadonlySet<string> = new Set(
  METRIC_TYPES.filter((metric) => metric.category === "clinical").map((metric) => metric.code),
);
