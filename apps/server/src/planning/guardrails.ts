import { type WorkoutBlock, type WorkoutThresholds, flattenBlocks, stepSeconds, targetIntensity } from "@supabody/shared";
import { addDays } from "../ingest/time.js";
import { projectLoadSeries } from "../metrics/load.js";
import { mondayOf } from "../metrics/plan-targets.js";
import type { Run } from "../metrics/running-base.js";
import { type AvailabilityView, availabilityWarnings } from "./availability.js";

/**
 * The numbers of planned training, and flags only where strong research speaks
 * to them (docs/research/running-plans.md): a single run much longer than the
 * recent longest (frandsen2025), the taper before a half or full marathon
 * (bosquet2007), and days that do not fit the week the user described. Flags
 * inform the assistant, which designs the plan; they decide nothing.
 */
export type FlagLevel = "note" | "warn" | "strong";

export interface GuardrailFlag {
  code: "long_run_jump" | "taper_missing" | "taper_too_deep" | "availability";
  level: FlagLevel;
  date?: string;
  weekStart?: string;
  message: string;
  /** Key of the source in the review's reference list. */
  source: string;
}

export interface CheckedWorkout {
  date: string;
  name: string;
  sport: string;
  distanceM: number | null;
  /** True when the distance was worked out from planned time and the user's typical speed. */
  distanceEstimated: boolean;
  durationS: number | null;
  load: number | null;
  /** Seconds planned at or above threshold-like effort; null when it cannot be told. */
  hardS: number | null;
  hard: boolean;
}

export interface CheckedWeek {
  weekStart: string;
  workouts: number;
  runs: number;
  runDistanceM: number;
  durationS: number;
  load: number;
  hardSessions: number;
  /** Share of planned time below threshold-like effort, where it can be told. */
  easyShare: number | null;
  unscoredWorkouts: number;
  /** The week's longest run (planned), and the longest run in the 30 days before it (done or planned). */
  longestRunM: number;
  longestBeforeM: number;
  /** Running distance against the week before (done and planned), as a fraction: 0.1 = 10 % more. */
  runDistanceChange: number | null;
  /** Fitness (CTL) at the end of the week if the plan is followed, and its change over the week. */
  fitnessEnd: number;
  fitnessChange: number;
}

/**
 * A step at or above this fraction of threshold counts as hard: roughly half-marathon pace and faster for
 * running speed and heart rate, the upper sweet spot and above for power. Marathon pace (about 88–92 % of
 * threshold speed) stays moderate.
 */
const HARD_INTENSITY: Record<"power" | "heart_rate" | "pace" | "rpe", number> = { power: 0.9, heart_rate: 0.95, pace: 0.95, rpe: 0.95 };
/** Zones at or above this number count as hard. */
const HARD_ZONE = 4;
/** A workout with at least this much hard time is a hard session. */
const HARD_SESSION_S = 8 * 60;
/** Without steps: an average intensity this high (load per hour ≥ 72) makes a hard session. */
const HARD_AVERAGE_INTENSITY = 0.85;

/** Seconds at hard effort in a structured workout, or null when any step's effort or length is unknown. */
export function hardSeconds(blocks: WorkoutBlock[], thresholds: WorkoutThresholds): number | null {
  let hard = 0;
  for (const step of flattenBlocks(blocks)) {
    if (step.intensity && step.intensity !== "active") continue;
    const seconds = stepSeconds(step, thresholds);
    const target = step.targets?.find((candidate) => candidate.metric !== "cadence");
    if (!target) continue; // An active step without a target is taken as steady running.
    const intensity = target.unit === "zone" ? (target.low >= HARD_ZONE ? 1 : 0) : targetIntensity(target, thresholds);
    if (intensity === null || seconds === null) return null;
    if (intensity >= HARD_INTENSITY[target.metric as keyof typeof HARD_INTENSITY]) hard += seconds;
  }
  return hard;
}

/** Whether a workout is a hard session, from its hard time, else from its average intensity. */
export function isHard(workout: Pick<CheckedWorkout, "hardS" | "durationS" | "load">): boolean {
  if (workout.hardS !== null) return workout.hardS >= HARD_SESSION_S;
  if (workout.load === null || !workout.durationS) return false;
  return Math.sqrt(workout.load / 100 / (workout.durationS / 3600)) >= HARD_AVERAGE_INTENSITY;
}

const isRun = (sport: string) => sport === "running";
const km = (metres: number) => `${(metres / 1000).toFixed(1)} km`;

/**
 * Long-run spikes: a single run longer than the longest of the 30 days before it (completed or planned).
 * Overuse injuries were about 1.5–1.6 times as frequent for runs 10–100 % longer and 2.3 times for runs more
 * than twice as long (frandsen2025).
 */
const LONG_RUN_WARN = 0.1;
const LONG_RUN_STRONG = 1;
/** Runs shorter than this are not compared: a jump from 4 to 5 km is no concern. */
const LONG_RUN_MIN_M = 8000;
/** The taper studies concern events of about an hour and more; shorter races are left to the assistant. */
const TAPER_MIN_RACE_M = 15_000;

export interface RaceDay {
  date: string;
  name: string;
  priority: "A" | "B" | "C" | null;
  sport: string | null;
  /** Race distance in metres, when known: 5 and 10 km races taper in race week only. */
  distanceM?: number | null;
}

export interface GuardrailInput {
  today: string;
  /** Planned workouts still to do in the checked weeks, drafts included, in any order. */
  workouts: CheckedWorkout[];
  /** Completed runs from at least 42 days before the first planned day, up to today. */
  history: Run[];
  availability: AvailabilityView | null;
  races: RaceDay[];
  /** Fitness and fatigue at the start of the first checked day, and that day. */
  start: { date: string; ctl: number; atl: number };
  /** Training stress already done on days inside the checked range. */
  doneStress: Map<string, number>;
}

export interface GuardrailResult {
  weeks: CheckedWeek[];
  flags: GuardrailFlag[];
}

export function checkPlan(input: GuardrailInput): GuardrailResult {
  const flags: GuardrailFlag[] = [];
  const workouts = [...input.workouts].sort((a, b) => a.date.localeCompare(b.date));
  if (workouts.length === 0) return { weeks: [], flags };
  const raceDates = new Set(input.races.map((race) => race.date));

  // 1. Single-run spikes against the longest run of the previous 30 days.
  const runs = [
    ...input.history.filter((run) => run.distanceM !== null).map((run) => ({ date: run.date, distanceM: run.distanceM! })),
    ...workouts.filter((workout) => isRun(workout.sport) && workout.distanceM !== null).map((workout) => ({ date: workout.date, distanceM: workout.distanceM! })),
  ];
  const longestBefore = (date: string) => Math.max(0, ...runs.filter((run) => run.date >= addDays(date, -30) && run.date < date).map((run) => run.distanceM));
  for (const workout of workouts) {
    if (!isRun(workout.sport) || workout.distanceM === null || workout.distanceM < LONG_RUN_MIN_M || raceDates.has(workout.date)) continue;
    const longest = longestBefore(workout.date);
    if (longest === 0) {
      flags.push({ code: "long_run_jump", level: "warn", date: workout.date, source: "frandsen2025", message: `${workout.date} ${workout.name}: ${km(workout.distanceM)} with no run recorded or planned in the 30 days before, so there is no recent longest run to compare with.` });
      continue;
    }
    const jump = workout.distanceM / longest - 1;
    if (jump <= LONG_RUN_WARN) continue;
    flags.push({
      code: "long_run_jump",
      level: jump > LONG_RUN_STRONG ? "strong" : "warn",
      date: workout.date,
      source: "frandsen2025",
      message:
        `${workout.date} ${workout.name}: ${workout.distanceEstimated ? "about " : ""}${km(workout.distanceM)}, ${Math.round(jump * 100)} % longer than the longest run in the 30 days before (${km(longest)}). ` +
        "In a cohort of 5,205 runners, single runs more than 10 % longer than the 30-day longest went with about 1.5 times the rate of overuse injury (2.3 times above double the distance); week-to-week changes in distance did not.",
    });
  }

  // Weekly totals.
  const byWeek = new Map<string, CheckedWeek & { easyS: number; knownS: number; longestDate: string }>();
  for (const workout of workouts) {
    const weekStart = mondayOf(workout.date);
    const week = byWeek.get(weekStart) ?? { weekStart, workouts: 0, runs: 0, runDistanceM: 0, durationS: 0, load: 0, hardSessions: 0, easyShare: null, unscoredWorkouts: 0, longestRunM: 0, longestBeforeM: 0, runDistanceChange: null, fitnessEnd: 0, fitnessChange: 0, easyS: 0, knownS: 0, longestDate: "" };
    week.workouts++;
    if (isRun(workout.sport)) {
      week.runs++;
      week.runDistanceM += workout.distanceM ?? 0;
      if ((workout.distanceM ?? 0) > week.longestRunM) {
        week.longestRunM = workout.distanceM!;
        week.longestDate = workout.date;
      }
    }
    week.durationS += workout.durationS ?? 0;
    if (workout.load === null) week.unscoredWorkouts++;
    else week.load += workout.load;
    if (workout.hard) week.hardSessions++;
    if (workout.durationS) {
      const hard = workout.hardS ?? (workout.hard ? workout.durationS : 0);
      week.knownS += workout.durationS;
      week.easyS += Math.max(0, workout.durationS - hard);
    }
    byWeek.set(weekStart, week);
  }
  // Running per week, done and planned, to compare each week with the one before.
  const ranByWeek = new Map<string, number>();
  for (const run of runs) ranByWeek.set(mondayOf(run.date), (ranByWeek.get(mondayOf(run.date)) ?? 0) + run.distanceM);
  // Fitness if the plan is followed.
  const stress = new Map(input.doneStress);
  for (const workout of workouts) if (workout.load !== null && workout.date >= input.start.date) stress.set(workout.date, (stress.get(workout.date) ?? 0) + workout.load);
  const series = projectLoadSeries(input.start, stress, input.start.date, workouts.at(-1)!.date);
  const fitnessOn = (date: string) => (series.find((day) => day.localDate === date) ?? (date < input.start.date ? { ctl: input.start.ctl } : series.at(-1)!)).ctl;

  const weeks: CheckedWeek[] = [...byWeek.values()]
    .sort((a, b) => a.weekStart.localeCompare(b.weekStart))
    .map(({ easyS, knownS, longestDate, ...week }) => {
      const before = ranByWeek.get(addDays(week.weekStart, -7)) ?? 0;
      const now = ranByWeek.get(week.weekStart) ?? 0;
      const end = fitnessOn(addDays(week.weekStart, 6));
      const start = fitnessOn(addDays(week.weekStart, -1));
      return {
        ...week,
        runDistanceM: Math.round(week.runDistanceM),
        load: Math.round(week.load),
        easyShare: knownS ? Number((easyS / knownS).toFixed(2)) : null,
        longestRunM: Math.round(week.longestRunM),
        longestBeforeM: longestDate ? Math.round(longestBefore(longestDate)) : 0,
        runDistanceChange: before > 0 ? Number((now / before - 1).toFixed(2)) : null,
        fitnessEnd: Number(end.toFixed(1)),
        fitnessChange: Number((end - start).toFixed(1)),
      };
    });

  // 2. Taper before an A race of a half marathon or longer that the checked weeks lead up to.
  for (const race of input.races) {
    if (race.priority !== "A" || (race.sport && !isRun(race.sport))) continue;
    if (race.distanceM !== null && race.distanceM !== undefined && race.distanceM < TAPER_MIN_RACE_M) continue;
    const taperWeeks = 2;
    const taperFrom = addDays(race.date, -(7 * taperWeeks - 1));
    const beforeFrom = addDays(taperFrom, -28);
    // Completed runs count too: the build weeks may be behind the user already.
    const sum = (from: string, to: string) => runs.filter((run) => run.date >= from && run.date < to).reduce((total, run) => total + run.distanceM, 0);
    if (workouts[0]!.date > taperFrom || workouts.at(-1)!.date < addDays(race.date, -1)) continue;
    const taper = sum(taperFrom, race.date) / taperWeeks;
    const build = sum(beforeFrom, taperFrom) / 4;
    if (build === 0) continue;
    const cut = 1 - taper / build;
    const evidence = "In a meta-analysis, tapers of about two weeks that cut volume progressively by roughly 40–60 % while keeping intensity and frequency gave the largest gains.";
    if (cut < 0.3) flags.push({ code: "taper_missing", level: "warn", date: race.date, source: "bosquet2007", message: `${race.name} on ${race.date}: running in the last two weeks is ${Math.round(cut * 100)} % below the four weeks before. ${evidence}` });
    else if (cut > 0.75) flags.push({ code: "taper_too_deep", level: "note", date: race.date, source: "bosquet2007", message: `${race.name} on ${race.date}: running in the last two weeks is ${Math.round(cut * 100)} % below the four weeks before. ${evidence}` });
  }

  // 3. The week the user described.
  for (const message of availabilityWarnings(input.availability, workouts.map((workout) => ({ date: workout.date, name: workout.name, durationS: workout.durationS })))) {
    flags.push({ code: "availability", level: "note", source: "user", message });
  }

  const order: Record<FlagLevel, number> = { strong: 0, warn: 1, note: 2 };
  flags.sort((a, b) => order[a.level] - order[b.level] || (a.date ?? a.weekStart ?? "").localeCompare(b.date ?? b.weekStart ?? ""));
  return { weeks, flags };
}
