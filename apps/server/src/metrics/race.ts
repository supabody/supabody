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
