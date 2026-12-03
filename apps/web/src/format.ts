import { PACE_SPORTS, type Profile, type Sport } from "@supabody/shared";

export type Units = Profile["unitSystem"];
const DASH = "–";
const KM_PER_MILE = 1.609344;

const words = (id: string) => id.replaceAll("_", " ");

/** "Cycling", or "Cycling, road" when the more specific type is known. */
export function sportName(sport: string, subSport?: string): string {
  const name = words(sport).charAt(0).toUpperCase() + words(sport).slice(1);
  return subSport && subSport !== "generic" ? `${name}, ${words(subSport)}` : name;
}

export function duration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return DASH;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

export function hoursMinutes(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return DASH;
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

export function distance(metres: number | null | undefined, units: Units, sport?: string): string {
  if (metres === null || metres === undefined) return DASH;
  if (sport === "swimming") return units === "imperial" ? `${Math.round(metres * 1.09361).toLocaleString()} yd` : `${Math.round(metres).toLocaleString()} m`;
  const value = units === "imperial" ? metres / 1000 / KM_PER_MILE : metres / 1000;
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units === "imperial" ? "mi" : "km"}`;
}

export function elevation(metres: number | null | undefined, units: Units): string {
  if (metres === null || metres === undefined) return DASH;
  return units === "imperial" ? `${Math.round(metres * 3.28084).toLocaleString()} ft` : `${Math.round(metres).toLocaleString()} m`;
}

/** Speed in the unit shown for charts: km/h or mph. */
export const speedValue = (mps: number, units: Units) => (units === "imperial" ? (mps * 3.6) / KM_PER_MILE : mps * 3.6);
export const speedUnit = (units: Units) => (units === "imperial" ? "mph" : "km/h");
export const elevationValue = (metres: number, units: Units) => (units === "imperial" ? metres * 3.28084 : metres);
export const elevationUnit = (units: Units) => (units === "imperial" ? "ft" : "m");
export const weightValue = (kg: number, units: Units) => (units === "imperial" ? kg * 2.20462 : kg);
export const weightUnit = (units: Units) => (units === "imperial" ? "lb" : "kg");

/** Pace for sports measured that way (running, swimming, …), speed for the rest. */
export function speedOrPace(mps: number | null | undefined, units: Units, sport: string): string {
  if (mps === null || mps === undefined || mps <= 0) return DASH;
  if (!PACE_SPORTS.has(sport as Sport)) return `${speedValue(mps, units).toFixed(1)} ${speedUnit(units)}`;
  const per = sport === "swimming" ? (units === "imperial" ? 91.44 : 100) : units === "imperial" ? KM_PER_MILE * 1000 : 1000;
  const label = sport === "swimming" ? (units === "imperial" ? "/100 yd" : "/100 m") : units === "imperial" ? "/mi" : "/km";
  return `${duration(per / mps)} ${label}`;
}

export function whole(value: number | null | undefined, unit: string): string {
  return value === null || value === undefined ? DASH : `${Math.round(value).toLocaleString()} ${unit}`;
}

/** "Mon 30 Nov 2026" from a local date (YYYY-MM-DD), without shifting it across time zones. */
export function dateLabel(localDate: string, style: "long" | "short" = "long"): string {
  const date = new Date(`${localDate}T12:00:00Z`);
  return date.toLocaleDateString(undefined, style === "long" ? { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" } : { day: "numeric", month: "short", timeZone: "UTC" });
}

/** Clock time of an instant in the offset it was recorded with. */
export function clockTime(iso: string, utcOffsetSeconds: number | null): string {
  if (utcOffsetSeconds === null) return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return new Date(Date.parse(iso) + utcOffsetSeconds * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
}

export function dateTime(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "never";
}

const SOURCES: Record<string, string> = { garmin: "Garmin", intervals_icu: "Intervals.icu", apple_health: "Apple Health", file: "Uploaded file", manual: "Manual entry", assistant: "AI assistant" };
export const sourceName = (source: string) => SOURCES[source] ?? source;
