import { addDays } from "../ingest/time.js";
import { projectLoadSeries } from "./load.js";

/**
 * Week-by-week load targets towards a goal, with fixed, sensible structure
 * instead of settings: build weeks that grow a little, a lighter week every
 * fourth week, and a taper into an event. The assistant fills each week with
 * workouts of its choosing; the targets only say how much.
 *
 * Load is in the same units as training stress (an hour at threshold = 100).
 * Hours are a rough guide at a mostly easy mix (about 60 load per hour).
 */
export type WeekPhase = "build" | "recovery" | "taper" | "race";

export interface WeeklyTarget {
  /** Monday of the week. */
  weekStart: string;
  phase: WeekPhase;
  load: number;
  hours: number;
  /** Running distance in metres; added by the caller for running goals. */
  distanceM?: number;
  /** The week's long run in metres, for running goals (see longRunTargets). */
  longRunM?: number;
}

export interface PlanTargetInput {
  /** First day to plan; targets start with the week (Monday) containing it. */
  from: string;
  /** Last day to plan: the event date, or the plan's end. */
  to: string;
  /** Whether `to` is an event to taper for. */
  event: boolean;
  /** Fitness (CTL) and fatigue (ATL) now. */
  ctl: number;
  atl: number;
  /** Hours a week the user can train; caps the load when known. */
  weeklyHours: number | null;
  /** Taper weeks before race week; default by plan length (1 under ten weeks, else 2). */
  taperWeeks?: number;
  /** Most the weekly load may grow to, as a multiple of the start. Default: no limit besides the hours. */
  maxGrowth?: number;
}

export interface PlanTargets {
  weeks: WeeklyTarget[];
  startingWeeklyLoad: number;
  peakWeeklyLoad: number;
  /** Fitness and form on the last day if every week hits its target. */
  projected: { date: string; fitness: number; form: number };
  notes: string[];
}

/** Weekly growth in build weeks: about 1–2 fitness points a week for most people, well inside a safe ramp. */
const BUILD_GROWTH = 1.08;
/** A recovery week, after every three build weeks. */
const RECOVERY_SHARE = 0.65;
const RECOVERY_EVERY = 4;
/** Taper weeks before the event week, as shares of the peak week; the event week itself is lighter still. */
const TAPER_SHARES = [0.75, 0.6] as const;
const RACE_WEEK_SHARE = 0.45;
/** Someone starting from nothing begins at about two easy hours a week. */
const MIN_START_LOAD = 120;
export const LOAD_PER_HOUR = 60;

export const mondayOf = (date: string) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

export function planTargets(input: PlanTargetInput): PlanTargets {
  const first = mondayOf(input.from);
  const last = mondayOf(input.to);
  const weekStarts: string[] = [];
  for (let week = first; week <= last; week = addDays(week, 7)) weekStarts.push(week);
  const count = weekStarts.length;
  const notes: string[] = [];

  // Taper only into an event, and only when there is time to build before it.
  const taperWeeks = !input.event || count < 4 ? 0 : Math.min(input.taperWeeks ?? (count < 10 ? 1 : 2), 2);
  const raceWeek = input.event && count >= 2;
  const buildCount = count - taperWeeks - (raceWeek ? 1 : 0);

  const hoursCap = input.weeklyHours ? input.weeklyHours * LOAD_PER_HOUR : Infinity;
  // Continue from what the person does now (CTL is about the average daily load).
  const start = Math.min(Math.max(input.ctl * 7, MIN_START_LOAD), hoursCap);
  const cap = Math.min(hoursCap, input.maxGrowth ? start * input.maxGrowth : Infinity);
  if (input.ctl * 7 > cap) notes.push(`Current training (about ${Math.round(input.ctl * 7)} load a week) is more than the ${input.weeklyHours} hours available allow; targets stay at what fits.`);

  const phases: Array<{ phase: WeekPhase; load: number }> = [];
  let level = start;
  for (let i = 0; i < buildCount; i++) {
    // A recovery week every fourth week, but never as the last week before the taper or race: that is the peak.
    if ((i + 1) % RECOVERY_EVERY === 0 && i < buildCount - 1) {
      phases.push({ phase: "recovery", load: level * RECOVERY_SHARE });
      continue;
    }
    if (i > 0) level = Math.min(level * BUILD_GROWTH, cap);
    phases.push({ phase: "build", load: level });
  }
  const peak = Math.max(start, ...phases.map((week) => week.load));
  for (const share of TAPER_SHARES.slice(TAPER_SHARES.length - taperWeeks)) phases.push({ phase: "taper", load: peak * share });
  if (raceWeek) phases.push({ phase: "race", load: peak * RACE_WEEK_SHARE });
  if (input.weeklyHours && level >= hoursCap && buildCount > 1) notes.push(`Build weeks level off at about ${input.weeklyHours} hours a week, the time available.`);
  if (input.event && count < 4) notes.push("Less than four weeks to the event: too short to build fitness; the weeks keep current training and ease into the event.");

  const round = (load: number) => Math.round(load / 5) * 5;
  const weeks = weekStarts.map((weekStart, i) => {
    const load = round(phases[i]!.load);
    return { weekStart, phase: phases[i]!.phase, load, hours: Math.round((load / LOAD_PER_HOUR) * 2) / 2 };
  });

  // Spread each week evenly over its days to see where fitness and form end up.
  const stress = new Map<string, number>();
  for (const week of weeks) for (let day = 0; day < 7; day++) stress.set(addDays(week.weekStart, day), week.load / 7);
  const from = input.from > first ? input.from : first;
  const series = projectLoadSeries({ ctl: input.ctl, atl: input.atl }, stress, from, input.to);
  const end = series.at(-1);
  return {
    weeks,
    startingWeeklyLoad: round(start),
    peakWeeklyLoad: round(peak),
    projected: { date: input.to, fitness: Number((end?.ctl ?? input.ctl).toFixed(1)), form: Number((end?.tsb ?? input.ctl - input.atl).toFixed(1)) },
    notes,
  };
}

/**
 * The long run each week towards a running race (docs/research/running-plans.md,
 * sections 2–3 and the summary rules 1, 2, 7, 8 and 12): one long run a week,
 * each at most 10 % longer than the longest of the weeks before it (Frandsen et
 * al. 2025 found more injuries above that), shorter in recovery weeks, cut in
 * the taper, and none in race week, where the race is the long effort.
 *
 * The peak suits the race distance: 25–35 km is the marathon range and under
 * 25 km went with slower finishes (Fokkema et al. 2020), 18–22 km for the half;
 * the shorter races are coaching practice. When the time to the race is too
 * short to reach it in safe steps, the result says so instead of taking bigger
 * steps.
 */
export function peakLongRun(raceDistanceM: number): { lowM: number; targetM: number; highM: number } | null {
  if (raceDistanceM <= 7_500) return { lowM: 8_000, targetM: 10_000, highM: 14_000 };
  if (raceDistanceM <= 15_000) return { lowM: 12_000, targetM: 15_000, highM: 18_000 };
  if (raceDistanceM <= 25_000) return { lowM: 18_000, targetM: 20_000, highM: 22_000 };
  if (raceDistanceM <= 45_000) return { lowM: 25_000, targetM: 32_000, highM: 35_000 };
  return null;
}

/**
 * Running-race defaults for planTargets: race week alone tapers a 5 or 10 km,
 * one more week the half and two more the marathon (Bosquet et al. 2007; shorter
 * races are practice), and weekly running grows to at most 1.5 times what the
 * runner does now, which keeps a 40 km week within the 40–65 km typical of
 * recreational marathoners (Fokkema et al. 2020). The growth limit is practice.
 */
export function runningTargetDefaults(raceDistanceM: number): { taperWeeks: number; maxGrowth: number } {
  return { taperWeeks: raceDistanceM <= 15_000 ? 0 : raceDistanceM <= 25_000 ? 1 : 2, maxGrowth: 1.5 };
}

/** Share of the 30-day longest a planned run may reach: the 10 % the research supports. */
const LONG_RUN_STEP = 1.1;
/** Weeks back that still count as "the previous 30 days". */
const LONG_RUN_WINDOW_WEEKS = 4;
const LONG_RUN_RECOVERY = 0.75;
/** Long runs in the taper weeks, as shares of the peak long run, the last taper week last. */
const LONG_RUN_TAPER = [0.75, 0.55] as const;
/** Marathoners whose longest run stayed under this finished about 13 minutes slower (Fokkema et al. 2020). */
const MARATHON_LONG_RUN_FLOOR = 25_000;

/** Rounded down, so rounding never takes a run past the 10 % step: to 100 m under 10 km, to 500 m above. */
const roundDown = (metres: number) => {
  const step = metres < 10_000 ? 100 : 500;
  return Math.floor(metres / step) * step;
};

export interface LongRunPlan {
  /** Long run per week in metres, in the order of the weeks given; null in race week. */
  longRunsM: Array<number | null>;
  peakM: number;
  targetPeakM: number;
  notes: string[];
}

export function longRunTargets(weeks: Array<Pick<WeeklyTarget, "phase">>, input: { longest30DaysM: number | null; raceDistanceM: number }): LongRunPlan | null {
  const range = peakLongRun(input.raceDistanceM);
  if (range === null || !input.longest30DaysM || input.longest30DaysM < 1_000) return null;
  const targetPeakM = range.targetM;
  const km = (metres: number) => `${Number((metres / 1000).toFixed(1))} km`;
  // What counts as "the longest of the previous 30 days": the recent longest, then each planned week's long run.
  const history: number[] = [input.longest30DaysM];
  const longRunsM: Array<number | null> = [];
  let lastBuild = Math.min(input.longest30DaysM, targetPeakM);
  let peakM = 0;
  const taperWeeks = weeks.filter((week) => week.phase === "taper").length;
  let taperIndex = LONG_RUN_TAPER.length - taperWeeks;
  for (const week of weeks) {
    const recentLongest = Math.max(...history.slice(-LONG_RUN_WINDOW_WEEKS));
    let long: number | null;
    if (week.phase === "build") {
      long = Math.min(targetPeakM, roundDown(recentLongest * LONG_RUN_STEP));
      lastBuild = long;
      peakM = Math.max(peakM, long);
    } else if (week.phase === "recovery") {
      long = roundDown(lastBuild * LONG_RUN_RECOVERY);
    } else if (week.phase === "taper") {
      long = roundDown(Math.max(peakM, lastBuild) * LONG_RUN_TAPER[Math.max(0, taperIndex++)]!);
    } else {
      long = null;
    }
    longRunsM.push(long);
    history.push(long ?? 0);
  }
  peakM = Math.max(peakM, ...longRunsM.map((long) => long ?? 0));

  const notes: string[] = [];
  if (input.longest30DaysM > targetPeakM) notes.push(`The longest run of the last 30 days (${km(input.longest30DaysM)}) is already beyond what this race needs; long runs stay at about ${km(targetPeakM)}.`);
  else if (peakM < range.lowM) {
    notes.push(
      `In steps of at most 10 % from the ${km(input.longest30DaysM)} of the last 30 days, the long run reaches ${km(peakM)} before the taper, short of the ${range.lowM / 1000}–${km(range.highM)} that suits this race. ` +
        (range.lowM === MARATHON_LONG_RUN_FLOOR ? "Marathoners whose longest run stayed under 25 km finished about 13 minutes slower on average. " : "") +
        "Bigger steps raise the injury risk; the honest options are a later race, a shorter race, or this race with a more modest goal.",
    );
  }
  notes.push("Long runs grow at most 10 % past the longest of the 30 days before, are shorter in recovery weeks and cut in the taper; in race week the race is the long effort.");
  return { longRunsM, peakM, targetPeakM, notes };
}

/**
 * Running distance and long run for each week of a running goal's targets:
 * each week's load as distance, scaled from what the user runs now; race week
 * as the race plus a little easy running; and long runs (longRunTargets) for a
 * race. The examples in the running-plan guide come from this.
 */
export function runningTargets(
  targets: Pick<PlanTargets, "weeks" | "startingWeeklyLoad" | "peakWeeklyLoad">,
  input: { recentWeeklyM: number; longest30DaysM: number | null; raceDistanceM: number | null },
): { weeks: WeeklyTarget[]; longRuns: LongRunPlan | null; notes: string[] } {
  const notes: string[] = [];
  let weeks = targets.weeks;
  const race = input.raceDistanceM;
  if (input.recentWeeklyM > 0 && targets.startingWeeklyLoad > 0) {
    const perLoad = input.recentWeeklyM / targets.startingWeeklyLoad;
    const peakDistance = perLoad * targets.peakWeeklyLoad;
    weeks = weeks.map((week) => {
      const scaled = perLoad * week.load;
      const distance = week.phase === "race" && race ? Math.min(scaled, peakDistance * 0.3) + race : scaled;
      return { ...week, distanceM: Math.round(distance / 500) * 500 };
    });
    notes.push(
      `Running distances start from the ${Math.round(input.recentWeeklyM / 1000)} km a week the user ran on average over the last four weeks and grow with the load` +
        (race ? ", to at most 1.5 times that; race week includes the race." : "."),
    );
  }
  const longRuns = race ? longRunTargets(weeks, { longest30DaysM: input.longest30DaysM, raceDistanceM: race }) : null;
  if (longRuns) {
    weeks = weeks.map((week, i) => (longRuns.longRunsM[i] ? { ...week, longRunM: longRuns.longRunsM[i] } : week));
    notes.push(...longRuns.notes);
  } else if (race && !input.longest30DaysM) {
    notes.push("No run in the last 30 days, so there is no safe starting point for long runs: begin with easy running or run/walk (get_planning_guide, special_cases) and generate targets again after a few weeks.");
  }
  return { weeks, longRuns, notes };
}
