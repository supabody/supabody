/**
 * A finishing-time estimate for a running race from recent best efforts, using
 * Riegel's formula: T2 = T1 × (D2 / D1)^1.06. It is a rough guide that assumes
 * training suited to the distance; the further the race is from the effort it
 * comes from, the rougher it gets, so the closest distance is used.
 *
 * Best efforts are the fastest stretches inside workouts, usually not all-out
 * races, so the estimate tends to be on the slow side.
 */
export interface RunEffort {
  distanceM: number;
  timeS: number;
  activityId: string;
  date: string;
}

export interface RaceEstimate {
  timeS: number;
  basedOn: RunEffort;
  note: string;
}

const RIEGEL_EXPONENT = 1.06;
/** The activityId of an effort the user reported rather than one recorded in a workout. */
export const REPORTED = "reported";
/** Efforts shorter than this say little about longer races. */
const MIN_EFFORT_M = 1000;
/** Beyond this ratio the estimate is too rough to give. */
const MAX_RATIO = 9;

export interface RaceRange {
  /** Faster end: Riegel's formula from the closest best effort. */
  fastS: number;
  /** Slower end. */
  slowS: number;
  basedOn: RunEffort;
  note: string;
}

const MARATHON_M = 42_195;
const METRES_PER_MILE = 1609.344;

/**
 * Vickers & Vertosick (2016), model 1: marathon time from one shorter race and
 * typical weekly mileage (their supplement, CC BY). Returns seconds.
 */
export function vickersMarathon(effort: Pick<RunEffort, "distanceM" | "timeS">, weeklyDistanceM: number): number {
  const riegelSpeed = MARATHON_M / (effort.timeS * (MARATHON_M / effort.distanceM) ** 1.07);
  const miles = weeklyDistanceM / METRES_PER_MILE;
  const speed = 0.16018617 + 0.83076202 * riegelSpeed + 0.06423826 * (miles / 10);
  return MARATHON_M / speed;
}

/**
 * A range of finishing times (docs/research/running-plans.md, section 7).
 * Up to the half marathon, Riegel's formula is well calibrated for recreational
 * runners; the range allows for stretching from a shorter effort. For the
 * marathon Riegel is too fast for about half of runners, so the range spans
 * Riegel and the Vickers–Vertosick model, which adds weekly mileage.
 */
export function estimateRaceRange(distanceM: number, efforts: RunEffort[], weeklyDistanceM: number | null): RaceRange | null {
  const estimate = estimateRaceTime(distanceM, efforts);
  if (!estimate) return null;
  const ratio = distanceM / estimate.basedOn.distanceM;
  const marathon = distanceM > 40_000 && distanceM < 44_000 && estimate.basedOn.distanceM < 40_000;
  if (marathon && weeklyDistanceM !== null && weeklyDistanceM > 0) {
    const vickers = Math.round(vickersMarathon(estimate.basedOn, weeklyDistanceM));
    const fastS = Math.min(estimate.timeS, vickers);
    const slowS = Math.max(estimate.timeS, vickers, Math.round(fastS * 1.03));
    return {
      fastS,
      slowS,
      basedOn: estimate.basedOn,
      note:
        `${estimate.note} The range spans Riegel's formula and a model from recreational runners that adds weekly mileage (Vickers & Vertosick 2016), here about ${Math.round(weeklyDistanceM / 1000)} km a week. ` +
        "Riegel alone is often 10 minutes or more too fast for the marathon.",
    };
  }
  // Stretching to a longer race adds uncertainty; a shorter race from a longer effort does not slow down.
  const widen = ratio > 1 ? 0.02 + 0.03 * Math.log2(ratio) : 0.03;
  return {
    fastS: estimate.timeS,
    slowS: Math.round(estimate.timeS * (1 + widen)),
    basedOn: estimate.basedOn,
    note: `${estimate.note} The fast end is Riegel's formula; the slow end allows for stretching from a shorter effort.` + (marathon ? " Weekly running is unknown, so the marathon range may be too fast." : ""),
  };
}

export function estimateRaceTime(distanceM: number, efforts: RunEffort[]): RaceEstimate | null {
  const usable = efforts.filter((effort) => effort.distanceM >= MIN_EFFORT_M && effort.timeS > 0);
  const closest = usable.sort((a, b) => Math.abs(Math.log(distanceM / a.distanceM)) - Math.abs(Math.log(distanceM / b.distanceM)))[0];
  if (!closest) return null;
  const ratio = distanceM / closest.distanceM;
  if (ratio > MAX_RATIO || ratio < 1 / MAX_RATIO) return null;
  const timeS = Math.round(closest.timeS * ratio ** RIEGEL_EXPONENT);
  const km = (metres: number) => `${Number((metres / 1000).toFixed(1))} km`;
  const source = closest.activityId === REPORTED
    ? `From the ${km(closest.distanceM)} time the user reported as their current fitness. `
    : `From the fastest ${km(closest.distanceM)} in the last 90 days (${closest.date}). `;
  return {
    timeS,
    basedOn: closest,
    note:
      source +
      (ratio > 2.5 ? "That is much shorter than the race, so this assumes enough long runs to hold the pace." : "A rough guide, not a prediction."),
  };
}
