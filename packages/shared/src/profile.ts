import { z } from "zod";

/**
 * Profile data is the only data users may edit in the web and mobile apps.
 * Everything else (health, activity, nutrition, plans) is changed through MCP tools.
 */
export const sexSchema = z.enum(["female", "male", "intersex"]);
export const unitSystemSchema = z.enum(["metric", "imperial"]);
export const weightUnitSchema = z.enum(["kg", "lb"]);
export const lengthUnitSchema = z.enum(["cm", "in"]);

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a date as YYYY-MM-DD")
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "Not a real date");

const ianaTimeZone = z.string().refine((value) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, "Unknown time zone");

export const profileSchema = z.object({
  displayName: z.string().trim().min(1).max(100).nullable(),
  birthDate: isoDate.nullable(),
  sex: sexSchema.nullable(),
  gender: z.string().trim().min(1).max(50).nullable(),
  city: z.string().trim().min(1).max(100).nullable(),
  country: z.string().regex(/^[A-Z]{2}$/, "Expected an ISO 3166-1 alpha-2 country code").nullable(),
  timeZone: ianaTimeZone,
  unitSystem: unitSystemSchema,
  /** Unit for body weight; null follows unitSystem. */
  weightUnit: weightUnitSchema.nullable(),
  /** Unit for tape measurements of the body; null follows unitSystem. */
  lengthUnit: lengthUnitSchema.nullable(),
  /** Smallest weight change for planned strength sets, in kg (2.5, or 5 lb = 2.268); null = that default for the weight unit. */
  weightStepKg: z.number().min(0.1).max(25).nullable(),
  /** Off by default: alcohol is stored either way, and shown only when this is on. */
  alcoholTracking: z.boolean(),
  /** Which standard drink to show beside grams: US standard drinks (14 g) or UK units (10 ml of pure alcohol). */
  alcoholUnit: z.enum(["us", "uk"]),
  /** In-chat widgets: whether assistants that can show them get them with nutrition and weight results. On by default. */
  widgetsEnabled: z.boolean(),
  /** Whether widgets open with their details already shown. Off by default. */
  widgetsExpanded: z.boolean(),
});
export type Profile = z.infer<typeof profileSchema>;

/** Body of PATCH /api/profile: any subset of the profile. */
export const profileUpdateSchema = profileSchema.partial();
export type ProfileUpdate = z.infer<typeof profileUpdateSchema>;

export const defaultProfile: Profile = {
  displayName: null,
  birthDate: null,
  sex: null,
  gender: null,
  city: null,
  country: null,
  timeZone: "UTC",
  unitSystem: "metric",
  weightUnit: null,
  lengthUnit: null,
  weightStepKg: null,
  alcoholTracking: false,
  alcoholUnit: "us",
  widgetsEnabled: true,
  widgetsExpanded: false,
};

/** The unit the user weighs in: their own choice, else by unit system. */
export function weightUnitOf(profile: Pick<Profile, "weightUnit" | "unitSystem">): "kg" | "lb" {
  return profile.weightUnit ?? (profile.unitSystem === "imperial" ? "lb" : "kg");
}
