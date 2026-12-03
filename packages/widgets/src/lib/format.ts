import { common, fill } from "./strings.js";

/** Formatting shared by the widgets. Dates are local dates (YYYY-MM-DD) and are never run through a time zone. */

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const LOCALE = "en-GB";
const atNoon = (date: string) => new Date(`${date}T12:00:00Z`);
const dateFormat = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(LOCALE, { timeZone: "UTC", ...options });
const SHORT = dateFormat({ day: "numeric", month: "short" });
const LONG = dateFormat({ weekday: "short", day: "numeric", month: "short", year: "numeric" });
const WEEKDAY = dateFormat({ weekday: "short" });

export const shortDate = (date: string): string => SHORT.format(atNoon(date));
export const longDate = (date: string): string => LONG.format(atNoon(date));
export const weekday = (date: string): string => WEEKDAY.format(atNoon(date));
export const dateSpan = (from: string, to: string): string => (from === to ? longDate(from) : `${shortDate(from)} – ${shortDate(to)} ${to.slice(0, 4)}`);

export const unitOf = (key: string): string => common.units[key] ?? "g";
export const labelOf = (key: string): string => common.nutrients[key] ?? key;

/** Whole numbers for energy, milligrams and millilitres; grams with one decimal under 10. */
export function amount(value: number, unit: string): string {
  const digits = unit === "g" && Math.abs(value) < 10 && !Number.isInteger(value) ? 1 : 0;
  return value.toLocaleString(LOCALE, { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

/** A figure with its unit; water in litres from one litre up. */
export function withUnit(value: number, unit: string): string {
  if (unit === "ml" && Math.abs(value) >= 1000) return `${(value / 1000).toLocaleString(LOCALE, { maximumFractionDigits: 2 })} l`;
  return `${amount(value, unit)} ${unit}`;
}

/** A figure that may be missing. Missing is said in words; it is never shown as zero. */
export const orNotRecorded = (value: number | null | undefined, unit: string): string => (isNumber(value) ? withUnit(value, unit) : common.notRecorded);

const LB_PER_KG = 2.2046226218;
/** Body weight in the unit the user reads, one decimal. Results carry kilograms. */
export function weight(kg: number, unit: "kg" | "lb", signed = false): string {
  const value = unit === "lb" ? kg * LB_PER_KG : kg;
  const text = Math.abs(value).toLocaleString(LOCALE, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const sign = !signed ? (value < 0 ? "−" : "") : Number(value.toFixed(1)) === 0 ? "±" : value < 0 ? "−" : "+";
  return `${sign}${text} ${unit}`;
}
export const weightValue = (kg: number, unit: "kg" | "lb"): number => Number((unit === "lb" ? kg * LB_PER_KG : kg).toFixed(1));

export interface GoalLineView {
  kind?: string | undefined;
  goal?: number;
  actual?: number;
  status?: string;
  remaining?: number;
  over?: number;
  countedActiveKcal?: number;
  actualIsIncomplete?: boolean;
}

/** Where a figure stands against its goal, in the tool's own terms. */
export function statusText(line: GoalLineView, unit: string): string {
  const s = common.status;
  const budget = line.kind === "budget";
  switch (line.status) {
    case "reached":
      return s.reached;
    case "to_go":
      return isNumber(line.remaining) ? fill(s.to_go, { n: withUnit(line.remaining, unit) }) : "";
    case "under":
      return budget && isNumber(line.remaining) ? fill(s.budgetUnder, { n: withUnit(line.remaining, unit) }) : s.under;
    case "near":
      return budget && isNumber(line.remaining) ? fill(s.budgetNear, { n: withUnit(line.remaining, unit) }) : s.near;
    case "over":
      return isNumber(line.over) ? fill(budget ? s.budgetOver : s.over, { n: withUnit(line.over, unit) }) : "";
    case "not_recorded":
      return s.not_recorded;
    case "unknown":
      return s.unknown;
    default:
      return "";
  }
}

export const kindWord = (kind: string | undefined): string => (kind === "limit" ? common.limit : kind === "budget" ? common.budget : common.target);
