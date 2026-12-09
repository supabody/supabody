import { type WorkoutBlock, type WorkoutThresholds, flattenBlocks, stepSeconds, targetIntensity } from "@supabody/shared";
import { addDays } from "../ingest/time.js";
import { projectLoadSeries } from "../metrics/load.js";
import { mondayOf } from "../metrics/plan-targets.js";
import type { Run } from "../metrics/running-base.js";
import { type AvailabilityView, availabilityWarnings } from "./availability.js";

/**
 * Checks of planned training against what the research on running plans
 * supports (docs/research/running-plans.md). Each flag names its source, so the
 * assistant can explain it. Flags are advice: the user may have agreed otherwise.
 */
export type FlagLevel = "note" | "warn" | "strong";

export interface GuardrailFlag {
  code:
    | "long_run_jump"
    | "weekly_distance_jump"
    | "hard_days_back_to_back"
    | "many_hard_sessions"
    | "little_easy_running"
    | "no_lighter_week"
    | "taper_missing"
    | "taper_too_deep"
    | "ramp_too_fast"
    | "availability";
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
/** Weekly running distance rising more than this over two weeks went with more distance-related injuries in novices (nielsen2014). */
const WEEKLY_JUMP = 0.3;
/** Below this share of easy time, a week with several runs is mostly hard (most recreational plans keep 70–90 % easy). */
const MIN_EASY_SHARE = 0.7;
/** Runs shorter than this are not compared: a jump from 4 to 5 km is no concern. */
const LONG_RUN_MIN_M = 8000;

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
  for (const workout of workouts) {
    if (!isRun(workout.sport) || workout.distanceM === null || workout.distanceM < LONG_RUN_MIN_M || raceDates.has(workout.date)) continue;
    const from = addDays(workout.date, -30);
    const longest = Math.max(0, ...runs.filter((run) => run.date >= from && run.date < workout.date).map((run) => run.distanceM));
    if (longest === 0) {
      flags.push({ code: "long_run_jump", level: "warn", date: workout.date, source: "frandsen2025", message: `${workout.date} ${workout.name}: ${km(workout.distanceM)} with no run recorded or planned in the 30 days before. Start shorter and build up.` });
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
        "In a large study, runs more than 10 % longer than the recent longest went with more overuse injuries; build the long run in steps of 10 % or less, at most once a week.",
    });
  }

  // 2. Hard sessions on consecutive days.
  const hardDates = [...new Set(workouts.filter((workout) => workout.hard && !raceDates.has(workout.date)).map((workout) => workout.date))].sort();
  for (let i = 1; i < hardDates.length; i++) {
    if (addDays(hardDates[i - 1]!, 1) === hardDates[i]) {
      flags.push({ code: "hard_days_back_to_back", level: "warn", date: hardDates[i]!, source: "practice", message: `Hard sessions on ${hardDates[i - 1]} and ${hardDates[i]}. Put an easy day or a rest day between hard days.` });
    }
  }

  // Weekly totals.
  const byWeek = new Map<string, CheckedWeek & { easyS: number; knownS: number }>();
  for (const workout of workouts) {
    const weekStart = mondayOf(workout.date);
    const week = byWeek.get(weekStart) ?? { weekStart, workouts: 0, runs: 0, runDistanceM: 0, durationS: 0, load: 0, hardSessions: 0, easyShare: null, unscoredWorkouts: 0, easyS: 0, knownS: 0 };
    week.workouts++;
    if (isRun(workout.sport)) {
      week.runs++;
      week.runDistanceM += workout.distanceM ?? 0;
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
  const weeks: CheckedWeek[] = [...byWeek.values()]
    .sort((a, b) => a.weekStart.localeCompare(b.weekStart))
    .map(({ easyS, knownS, ...week }) => ({ ...week, runDistanceM: Math.round(week.runDistanceM), load: Math.round(week.load), easyShare: knownS ? Number((easyS / knownS).toFixed(2)) : null }));

  // 3. Many hard sessions in one week.
  for (const week of weeks) {
    if (week.hardSessions > 3) flags.push({ code: "many_hard_sessions", level: "warn", weekStart: week.weekStart, source: "casado2022", message: `Week of ${week.weekStart} has ${week.hardSessions} hard sessions. One or two a week is the usual default, three at most for experienced runners who run five days or more.` });
    if (week.runs >= 3 && week.easyShare !== null && week.easyShare < MIN_EASY_SHARE) {
      flags.push({ code: "little_easy_running", level: "note", weekStart: week.weekStart, source: "rosenblat2025", message: `Week of ${week.weekStart}: only ${Math.round(week.easyShare * 100)} % of the planned time is easy. Recreational plans usually keep about 70–90 % of running easy, whether polarised or pyramidal.` });
    }
  }

  // 3b. Weekly running distance against two weeks before, counting completed runs for weeks already behind.
  const ranByWeek = new Map<string, number>();
  for (const run of runs) ranByWeek.set(mondayOf(run.date), (ranByWeek.get(mondayOf(run.date)) ?? 0) + run.distanceM);
  for (const week of weeks) {
    const now = ranByWeek.get(week.weekStart) ?? 0;
    const before = ranByWeek.get(addDays(week.weekStart, -14)) ?? 0;
    if (before > 0 && now > before * (1 + WEEKLY_JUMP) && now - before >= 5000) {
      flags.push({
        code: "weekly_distance_jump",
        level: "note",
        weekStart: week.weekStart,
        source: "nielsen2014",
        message: `Week of ${week.weekStart}: ${km(now)} of running, ${Math.round((now / before - 1) * 100)} % more than two weeks earlier (${km(before)}). For newer runners, keeping the rise under about 30 % over two weeks is a sensible limit.`,
      });
    }
  }

  // 4. Lighter weeks: more than four weeks in a row without one.
  let sinceLighter = 0;
  let peak = 0;
  for (const week of weeks) {
    if (week.load > 0 && peak > 0 && week.load <= peak * 0.8) {
      sinceLighter = 0;
      peak = week.load;
      continue;
    }
    sinceLighter++;
    peak = Math.max(peak, week.load);
    if (sinceLighter === 5) flags.push({ code: "no_lighter_week", level: "note", weekStart: week.weekStart, source: "practice", message: `Five weeks in a row up to the week of ${week.weekStart} without a lighter week. A lighter week every fourth week is common practice.` });
  }

  // 5. Taper before an A race that the checked weeks lead up to.
  for (const race of input.races) {
    if (race.priority !== "A" || (race.sport && !isRun(race.sport))) continue;
    // A 5 or 10 km tapers in race week alone (practice); longer races over about two weeks (Bosquet et al. 2007).
    const short = race.distanceM !== null && race.distanceM !== undefined && race.distanceM <= 15_000;
    const taperWeeks = short ? 1 : 2;
    const taperFrom = addDays(race.date, -(7 * taperWeeks - 1));
    const beforeFrom = addDays(taperFrom, -28);
    // Completed runs count too: the build weeks may be behind the user already.
    const sum = (from: string, to: string) => runs.filter((run) => run.date >= from && run.date < to).reduce((total, run) => total + run.distanceM, 0);
    if (workouts[0]!.date > taperFrom || workouts.at(-1)!.date < addDays(race.date, -1)) continue;
    const taper = sum(taperFrom, race.date) / taperWeeks;
    const build = sum(beforeFrom, taperFrom) / 4;
    if (build === 0) continue;
    const cut = 1 - taper / build;
    const period = short ? "race week" : "the last two weeks";
    const advice = short ? "For a 5 or 10 km, shorter runs in race week with a little race pace are usual." : "A taper of about two weeks that cuts volume by roughly 40–60 % while keeping some intensity works best.";
    if (cut < (short ? 0.2 : 0.3)) flags.push({ code: "taper_missing", level: "warn", date: race.date, source: short ? "practice" : "bosquet2007", message: `${race.name} on ${race.date}: running in ${period} is only ${Math.round(cut * 100)} % below the weeks before. ${advice}` });
    else if (cut > 0.75) flags.push({ code: "taper_too_deep", level: "note", date: race.date, source: short ? "practice" : "bosquet2007", message: `${race.name} on ${race.date}: running in ${period} is ${Math.round(cut * 100)} % below the weeks before, more than the 40–60 % that works best. Keep some shorter runs with race-pace parts.` });
  }

  // 6. How fast fitness would rise if the plan is followed.
  const stress = new Map(input.doneStress);
  for (const workout of workouts) if (workout.load !== null && workout.date >= input.start.date) stress.set(workout.date, (stress.get(workout.date) ?? 0) + workout.load);
  const series = projectLoadSeries(input.start, stress, input.start.date, workouts.at(-1)!.date);
  for (const week of weeks) {
    const end = series.find((day) => day.localDate === addDays(week.weekStart, 6)) ?? series.at(-1)!;
    const before = series.find((day) => day.localDate === addDays(end.localDate, -7));
    if (!before) continue;
    const rise = end.ctl - before.ctl;
    if (rise > 6) flags.push({ code: "ramp_too_fast", level: rise > 8 ? "strong" : "warn", weekStart: week.weekStart, source: "practice", message: `Week of ${week.weekStart}: fitness would rise about ${rise.toFixed(1)} points, faster than the 6 a week most people absorb well. Spread the increase over more weeks.` });
  }

  // 7. The user's usual week.
  for (const message of availabilityWarnings(input.availability, workouts.map((workout) => ({ date: workout.date, name: workout.name, durationS: workout.durationS })))) {
    flags.push({ code: "availability", level: "note", source: "user", message });
  }

  const order: Record<FlagLevel, number> = { strong: 0, warn: 1, note: 2 };
  flags.sort((a, b) => order[a.level] - order[b.level] || (a.date ?? a.weekStart ?? "").localeCompare(b.date ?? b.weekStart ?? ""));
  return { weeks, flags };
}
