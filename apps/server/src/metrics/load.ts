import { addDays } from "../ingest/time.js";

export interface LoadDay {
  localDate: string;
  trainingStress: number;
  /** Fitness: 42-day exponentially weighted average of daily training stress. */
  ctl: number;
  /** Fatigue: 7-day exponentially weighted average. */
  atl: number;
  /** Form: yesterday's fitness minus yesterday's fatigue. */
  tsb: number;
}

const CTL_DAYS = 42;
const ATL_DAYS = 7;

/**
 * One day's training stress: the total, and the parts that count towards
 * fitness and fatigue (some activity types count only partly, see loadShare).
 * A plain number counts fully towards both.
 */
export type DayStress = number | { total: number; fitness: number; fatigue: number };

function parts(stress: DayStress | undefined): { total: number; fitness: number; fatigue: number } {
  if (stress === undefined) return { total: 0, fitness: 0, fatigue: 0 };
  return typeof stress === "number" ? { total: stress, fitness: stress, fatigue: stress } : stress;
}

/** Builds the continuous daily series from the first day with training stress up to `until`. */
export function computeLoadSeries(stressByDate: Map<string, DayStress>, until: string): LoadDay[] {
  const dates = [...stressByDate.keys()].sort();
  const first = dates[0];
  if (!first) return [];
  const series: LoadDay[] = [];
  let ctl = 0;
  let atl = 0;
  for (let date = first; date <= until; date = addDays(date, 1)) {
    const stress = parts(stressByDate.get(date));
    const tsb = ctl - atl;
    ctl += (stress.fitness - ctl) / CTL_DAYS;
    atl += (stress.fatigue - atl) / ATL_DAYS;
    series.push({ localDate: date, trainingStress: stress.total, ctl, atl, tsb });
  }
  return series;
}

export type RampStatus = "easing" | "steady" | "building" | "too_fast" | "not_enough_data";

/**
 * How fast fitness changed over the last seven days, in fitness points per
 * week, and a plain reading of it. More than about 6 points a week is a
 * common warning sign for overreaching; below zero the person is easing off.
 */
export function rampRate(series: ReadonlyArray<Pick<LoadDay, "localDate" | "ctl">>): { perWeek: number | null; status: RampStatus } {
  const last = series.at(-1);
  const weekBefore = last ? series.find((day) => day.localDate === addDays(last.localDate, -7)) : undefined;
  if (!last || !weekBefore) return { perWeek: null, status: "not_enough_data" };
  const perWeek = last.ctl - weekBefore.ctl;
  const status: RampStatus = perWeek < -1 ? "easing" : perWeek <= 2 ? "steady" : perWeek <= 6 ? "building" : "too_fast";
  return { perWeek: Number(perWeek.toFixed(1)), status };
}

/**
 * Carries fitness and fatigue forward from a known day through `from`..`to`
 * using the training stress expected on each day (planned workouts). Days
 * without an entry count as rest. Same arithmetic as computeLoadSeries.
 */
export function projectLoadSeries(start: { ctl: number; atl: number }, stressByDate: Map<string, number>, from: string, to: string): LoadDay[] {
  const series: LoadDay[] = [];
  let { ctl, atl } = start;
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const stress = stressByDate.get(date) ?? 0;
    const tsb = ctl - atl;
    ctl += (stress - ctl) / CTL_DAYS;
    atl += (stress - atl) / ATL_DAYS;
    series.push({ localDate: date, trainingStress: stress, ctl, atl, tsb });
  }
  return series;
}
