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
  /** The week's long run in metres, when the assistant sets one. */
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
  /** Taper weeks before race week, 0–2; default by plan length (1 under ten weeks, else 2). */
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
