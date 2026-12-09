import { addDays } from "../ingest/time.js";
import { mondayOf } from "./plan-targets.js";

/**
 * Where a runner stands before a plan is built: weekly distance and time, how
 * often they run, their longest recent runs and a critical-speed estimate.
 * These are the numbers a running plan starts from (see
 * docs/research/running-plans.md).
 */
export interface Run {
  activityId: string;
  date: string;
  distanceM: number | null;
  durationS: number | null;
}

export interface RunningWeek {
  weekStart: string;
  runs: number;
  distanceM: number;
  durationS: number;
}

export interface LongestRun {
  activityId: string;
  date: string;
  distanceM: number;
  durationS: number | null;
}

export interface RunningBase {
  weeks: RunningWeek[];
  /** Averages over the last four full weeks. */
  recent: { weeklyDistanceM: number; weeklyDurationS: number; runsPerWeek: number };
  longest30Days: LongestRun | null;
  longest90Days: LongestRun | null;
  /** Typical speed of the user's runs over the period, for turning planned minutes into distance. */
  typicalSpeedMps: number | null;
}

const round = (value: number) => Math.round(value);

function longestSince(runs: Run[], from: string, to: string): LongestRun | null {
  let best: Run | null = null;
  for (const run of runs) {
    if (run.date < from || run.date > to || run.distanceM === null) continue;
    if (!best || run.distanceM > best.distanceM!) best = run;
  }
  return best ? { activityId: best.activityId, date: best.date, distanceM: round(best.distanceM!), durationS: best.durationS === null ? null : round(best.durationS) } : null;
}

/** Median speed of runs that have both distance and time; null with fewer than three. */
export function typicalSpeed(runs: Run[]): number | null {
  const speeds = runs.flatMap((run) => (run.distanceM && run.durationS && run.distanceM > 500 ? [run.distanceM / run.durationS] : [])).sort((a, b) => a - b);
  if (speeds.length < 3) return null;
  return Number(speeds[Math.floor(speeds.length / 2)]!.toFixed(3));
}

/** The running base over the `weeks` weeks up to and including the week of `today`. */
export function runningBase(runs: Run[], today: string, weeks = 12): RunningBase {
  const thisWeek = mondayOf(today);
  const first = addDays(thisWeek, -7 * (weeks - 1));
  const byWeek = new Map<string, RunningWeek>();
  for (let week = first; week <= thisWeek; week = addDays(week, 7)) byWeek.set(week, { weekStart: week, runs: 0, distanceM: 0, durationS: 0 });
  for (const run of runs) {
    const week = byWeek.get(mondayOf(run.date));
    if (!week || run.date > today) continue;
    week.runs++;
    week.distanceM += run.distanceM ?? 0;
    week.durationS += run.durationS ?? 0;
  }
  const list = [...byWeek.values()].map((week) => ({ ...week, distanceM: round(week.distanceM), durationS: round(week.durationS) }));
  // The current week has only begun, so the average uses the four weeks before it.
  const full = list.slice(-5, -1);
  const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
  return {
    weeks: list,
    recent: {
      weeklyDistanceM: round(mean(full.map((week) => week.distanceM))),
      weeklyDurationS: round(mean(full.map((week) => week.durationS))),
      runsPerWeek: Number(mean(full.map((week) => week.runs)).toFixed(1)),
    },
    longest30Days: longestSince(runs, addDays(today, -29), today),
    longest90Days: longestSince(runs, addDays(today, -89), today),
    typicalSpeedMps: typicalSpeed(runs.filter((run) => run.date >= addDays(today, -89) && run.date <= today)),
  };
}

export interface CriticalSpeed {
  /** Critical speed in metres per second. */
  speedMps: number;
  /** Distance that can be covered above critical speed (D′), in metres. */
  dPrimeM: number;
  basedOn: Array<{ distanceM: number; timeS: number }>;
  note: string;
}

/** Efforts this long are the classic range for the distance–time model. */
const CS_MIN_S = 120;
const CS_MAX_S = 20 * 60;

/**
 * Critical speed from best efforts: a straight line through distance against
 * time (distance = CS × time + D′), fitted by least squares over efforts of
 * 2–20 minutes. Needs at least two efforts of clearly different length.
 * Smyth & Muniz-Pumares (2020) estimated it from the fastest 400 m, 800 m and
 * 5 km in recreational runners' training data; recreational marathons were run
 * at about 79–93 % of it.
 */
export function criticalSpeed(efforts: Array<{ distanceM: number; timeS: number }>): CriticalSpeed | null {
  const usable = efforts.filter((effort) => effort.timeS >= CS_MIN_S && effort.timeS <= CS_MAX_S && effort.distanceM > 0);
  if (usable.length < 2) return null;
  const times = usable.map((effort) => effort.timeS);
  if (Math.max(...times) < Math.min(...times) * 2) return null;
  const n = usable.length;
  const meanT = times.reduce((sum, t) => sum + t, 0) / n;
  const meanD = usable.reduce((sum, effort) => sum + effort.distanceM, 0) / n;
  let covariance = 0;
  let variance = 0;
  for (const effort of usable) {
    covariance += (effort.timeS - meanT) * (effort.distanceM - meanD);
    variance += (effort.timeS - meanT) ** 2;
  }
  const speed = covariance / variance;
  const dPrime = meanD - speed * meanT;
  // A negative D′ or an implausible speed means the efforts were not hard enough to fit the model.
  if (!(speed > 1.5 && speed < 7) || dPrime <= 0) return null;
  return {
    speedMps: Number(speed.toFixed(3)),
    dPrimeM: round(dPrime),
    basedOn: usable.map((effort) => ({ distanceM: effort.distanceM, timeS: effort.timeS })),
    note: "From the fastest efforts of 2–20 minutes in training, which are rarely all-out, so the true value may be a little higher.",
  };
}

/**
 * Pace bands for the main running sessions as percentages of threshold speed:
 * the same numbers as the sessions table of the running-plan guide
 * (plugins/src/skills/running-plan/references/sessions.md; guide.test.ts keeps
 * them in step). They are coaching practice, not research findings.
 */
export const PACE_BANDS = [
  { session: "easy", low: 72, high: 82 },
  { session: "long_run", low: 72, high: 85 },
  { session: "marathon_pace", low: 86, high: 92 },
  { session: "half_marathon_pace", low: 95, high: 97 },
  { session: "threshold", low: 97, high: 102 },
  { session: "10k_pace", low: 103, high: 105 },
  { session: "5k_pace_and_vo2_intervals", low: 106, high: 112 },
] as const;

export const paceText = (mps: number) => {
  const secondsPerKm = Math.round(1000 / mps);
  return `${Math.floor(secondsPerKm / 60)}:${String(secondsPerKm % 60).padStart(2, "0")}`;
};

/** Each band as minutes per kilometre for a threshold speed: slower end first, as runners read paces. */
export function paceBands(thresholdMps: number) {
  return PACE_BANDS.map((band) => ({
    session: band.session,
    percentThreshold: { low: band.low, high: band.high },
    perKm: `${paceText((band.low / 100) * thresholdMps)}–${paceText((band.high / 100) * thresholdMps)} /km`,
  }));
}
