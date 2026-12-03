import { type MetricCode, metric } from "./metrics.js";
import type { Profile } from "./profile.js";

/**
 * Body weight and tape measurements: units and the sites that can be measured.
 * Values are stored in the metric catalogue's unit (kg, cm); these helpers
 * convert at the edges.
 */
export type WeightUnit = "kg" | "lb";
export type LengthUnit = "cm" | "in";

/** International avoirdupois pound and international inch, both exact by definition (1959 agreement). */
export const KG_PER_LB = 0.45359237;
export const CM_PER_IN = 2.54;

export const kgFrom = (value: number, unit: WeightUnit): number => (unit === "lb" ? value * KG_PER_LB : value);
export const kgTo = (kg: number, unit: WeightUnit): number => (unit === "lb" ? kg / KG_PER_LB : kg);
export const cmFrom = (value: number, unit: LengthUnit): number => (unit === "in" ? value * CM_PER_IN : value);
export const cmTo = (cm: number, unit: LengthUnit): number => (unit === "in" ? cm / CM_PER_IN : cm);

type UnitChoice = Pick<Profile, "unitSystem" | "weightUnit" | "lengthUnit">;

/** The unit the user wants body weight shown in: their own choice, else the one of their unit system. */
export const preferredWeightUnit = (profile: UnitChoice): WeightUnit => profile.weightUnit ?? (profile.unitSystem === "imperial" ? "lb" : "kg");
/** The unit the user wants tape measurements shown in. */
export const preferredLengthUnit = (profile: UnitChoice): LengthUnit => profile.lengthUnit ?? (profile.unitSystem === "imperial" ? "in" : "cm");

/** Tape-measurement sites, in the order they are listed. Each is a metric in the catalogue, stored in cm. */
export const TAPE_SITES = [
  "waist_circumference",
  "hip_circumference",
  "neck_circumference",
  "chest_circumference",
  "shoulder_circumference",
  "upper_arm_circumference",
  "forearm_circumference",
  "thigh_circumference",
  "calf_circumference",
] as const satisfies readonly MetricCode[];
export type TapeSite = (typeof TAPE_SITES)[number];

const tapeSites: ReadonlySet<string> = new Set(TAPE_SITES);
export const isTapeSite = (code: string): code is TapeSite => tapeSites.has(code);
export const tapeSiteLabel = (code: TapeSite): string => metric(code).label;
