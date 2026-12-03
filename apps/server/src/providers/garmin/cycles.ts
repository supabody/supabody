import type { CanonicalCycle } from "../../ingest/canonical.js";
import { positive } from "../types.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON; every field is checked before use */
type Json = Record<string, any>;

/**
 * Garmin women's health (menstrual cycle tracking) → canonical cycles.
 *
 * Deliberately narrow: a cycle's start date and its lengths. Not stored: forecasts of
 * future cycles, fertile-window and ovulation estimates, phases (they follow from the
 * start date), logged symptoms, moods, notes and sexual activity, and anything about a
 * pregnancy. These are more sensitive and nothing in Dynadash uses them.
 */

const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const days = (value: unknown): number | null => {
  const n = positive(value);
  return n !== null && Number.isInteger(n) && n <= 366 ? n : null;
};

/** One item of the partner API's `mct` push. */
function mapPushCycle(item: Json): CanonicalCycle | null {
  if (!isDate(item.periodStartDate) || item.isPredictedCycle === true) return null;
  // Pregnancy tracking arrives in the same summary type; it is left out.
  if (item.pregnancySnapshot || item.dueDate || /TRIMESTER|PREGNAN|POSTPARTUM/i.test(String(item.currentPhaseType ?? ""))) return null;
  return {
    startDate: item.periodStartDate,
    periodLengthDays: days(item.periodLength),
    cycleLengthDays: days(item.cycleLength),
    predictedCycleLengthDays: days(item.predictedCycleLength),
  };
}

export function mapPushCycles(items: Json[]): CanonicalCycle[] {
  return items.map(mapPushCycle).filter((cycle): cycle is CanonicalCycle => cycle !== null);
}

/** The Personal API's cycle summary for a date (`MenstrualCycleSummaryDTO`): the cycle that date falls in. */
export function mapPersonalCycle(summary: Json | null): CanonicalCycle | null {
  const start = summary?.startDate?.localDate ?? summary?.startDate;
  if (!summary || !isDate(start) || summary.predictedCycle === true || summary.pregnancyCycle === true) return null;
  return { startDate: start, periodLengthDays: days(summary.periodLength), predictedCycleLengthDays: days(summary.predictedCycleLength) };
}

/** The first day of the cycle a Personal API summary describes, whether or not it is stored. Used to step back to the cycle before it. */
export function personalCycleStart(summary: Json | null): string | null {
  const start = summary?.startDate?.localDate ?? summary?.startDate;
  return isDate(start) ? start : null;
}
