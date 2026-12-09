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
/** Efforts shorter than this say little about longer races. */
const MIN_EFFORT_M = 1000;
/** Beyond this ratio the estimate is too rough to give. */
const MAX_RATIO = 9;

export interface RaceRange {
  /** Faster end: Riegel's formula from the closest best effort. */
  fastS: number;
  /** Slower end: what most runners with this training run. */
  slowS: number;
  basedOn: RunEffort;
  note: string;
}

/** Below this weekly running distance a marathon tends to slow down more than Riegel expects. */
const LOW_VOLUME_M = 40_000;
const MID_VOLUME_M = 60_000;

/**
 * A range of finishing times. Riegel's formula is the fast end. It predicts
 * marathons too fast for most recreational runners, more so for those who run
 * little (Vickers & Vertosick 2016), so the slow end widens with the distance
 * stretched from the effort and with low weekly volume.
 */
export function estimateRaceRange(distanceM: number, efforts: RunEffort[], weeklyDistanceM: number | null): RaceRange | null {
  const estimate = estimateRaceTime(distanceM, efforts);
  if (!estimate) return null;
  const ratio = distanceM / estimate.basedOn.distanceM;
  // Stretching to a longer race adds uncertainty; a shorter race from a longer effort does not slow down.
  let widen = ratio > 1 ? 0.02 + 0.03 * Math.log2(ratio) : 0.03;
  if (distanceM > 30_000 && weeklyDistanceM !== null) widen += weeklyDistanceM < LOW_VOLUME_M ? 0.08 : weeklyDistanceM < MID_VOLUME_M ? 0.04 : 0.01;
  const slowS = Math.round(estimate.timeS * (1 + widen));
  return {
    fastS: estimate.timeS,
    slowS,
    basedOn: estimate.basedOn,
    note:
      `${estimate.note} The fast end is Riegel's formula; the slow end allows for how recreational runners usually fare over the distance` +
      (distanceM > 30_000 && weeklyDistanceM !== null ? `, given about ${Math.round(weeklyDistanceM / 1000)} km of running a week.` : "."),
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
  return {
    timeS,
    basedOn: closest,
    note:
      `From the fastest ${km(closest.distanceM)} in the last 90 days (${closest.date}). ` +
      (ratio > 2.5 ? "That is much shorter than the race, so this assumes enough long runs to hold the pace." : "A rough guide, not a prediction."),
  };
}
