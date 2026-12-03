import type { Streams } from "../ingest/streams.js";

/**
 * Best efforts of one workout: the highest average power held for each standard
 * duration (the "power curve") and the shortest time taken for each standard
 * distance (the "pace curve").
 *
 * Windows are measured in wall-clock time. While the timer is paused the athlete
 * produces zero watts and covers no distance, so a pause can neither shorten a
 * window nor join two efforts into one that never happened.
 *
 * Method reference: the mean-maximal computation in GoldenCheetah (GPL-3.0) and
 * the power-curve code in sports-lib (AGPL-3.0) — resample to one value per
 * second, count missing readings as zero, slide a window. Written from scratch.
 */
export const POWER_DURATIONS_S = [5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 5400, 7200] as const;
/** 400 m, 1 km, 1 mile, 5 km, 10 km, half marathon, marathon. */
export const PACE_DISTANCES_M = [400, 1000, 1609.344, 5000, 10_000, 21_097.5, 42_195] as const;

/** Same rule as metrics/workout.ts: a longer gap between samples is a pause. */
const PAUSE_GAP_S = 10;
/** Readings above this are sensor spikes, not efforts. */
const MAX_PLAUSIBLE_POWER_W = 2500;
/** Fastest believable speed per sport (m/s); a faster step between two samples is a position glitch. */
const MAX_SPEED_MPS: Record<string, number> = {
  running: 12.5, walking: 12.5, hiking: 12.5, snowshoeing: 12.5, mountaineering: 12.5,
  swimming: 3, rowing: 8, paddling: 8, kayaking: 8, stand_up_paddleboarding: 8,
  cycling: 35, e_biking: 35, cross_country_skiing: 25, inline_skating: 25, ice_skating: 25,
};
const DEFAULT_MAX_SPEED_MPS = 70;

/**
 * Longest recording, in seconds after over-long pauses are shortened, that is resampled:
 * 14 days. Beyond it the samples are too sparse or the clock too broken for a best effort
 * to mean anything, and one value per second would cost memory without limit.
 */
export const MAX_RESAMPLED_SECONDS = 14 * 86_400;

/**
 * Power as one value per second of wall-clock time. Missing readings and pauses
 * are zero watts. A pause longer than `maxPauseS` is shortened to that length:
 * no window of interest can reach across it anyway. Returns null when the result
 * would be longer than `maxSeconds`; the size is known before anything is allocated.
 */
export function powerPerSecond(elapsed: Float64Array, power: Float64Array, maxPauseS: number, maxSeconds: number = MAX_RESAMPLED_SECONDS): Float64Array | null {
  const start = elapsed[0] ?? 0;
  /** Calls `fill(from, to, watts)` for each stretch of seconds in order; returns the total length, or null when it passes the limit. */
  const walk = (fill: (from: number, to: number, watts: number) => void): number | null => {
    let length = 0;
    // Wall-clock seconds cut out of over-long pauses so far.
    let removed = 0;
    for (let i = 0; i < power.length; i++) {
      const raw = power[i]!;
      const gap = i + 1 < elapsed.length ? elapsed[i + 1]! - elapsed[i]! : 1;
      if (!(gap > 0)) continue;
      const paused = gap > PAUSE_GAP_S;
      if (paused) removed += gap - Math.min(gap, maxPauseS);
      const target = Math.round(elapsed[i]! + gap - start - removed);
      // Not a number when the clock itself is broken (infinite or missing times): nothing to add.
      if (!(target > length)) continue;
      if (target > maxSeconds) return null;
      const watts = paused || Number.isNaN(raw) || raw < 0 || raw > MAX_PLAUSIBLE_POWER_W ? 0 : raw;
      fill(length, target, watts);
      length = target;
    }
    return length;
  };
  const length = walk(() => undefined);
  if (length === null) return null;
  const seconds = new Float64Array(length);
  walk((from, to, watts) => {
    if (watts !== 0) seconds.fill(watts, from, to);
  });
  return seconds;
}

/** Highest average over every window of each length, keyed by the length in seconds. Lengths longer than the data are left out. */
export function bestAverages(perSecond: Float64Array, durations: readonly number[]): Record<string, number> {
  const prefix = new Float64Array(perSecond.length + 1);
  for (let i = 0; i < perSecond.length; i++) prefix[i + 1] = prefix[i]! + perSecond[i]!;
  const best: Record<string, number> = {};
  for (const duration of durations) {
    if (duration > perSecond.length) continue;
    let max = 0;
    for (let end = duration; end <= perSecond.length; end++) {
      const sum = prefix[end]! - prefix[end - duration]!;
      if (sum > max) max = sum;
    }
    if (max > 0) best[String(duration)] = Math.round((max / duration) * 10) / 10;
  }
  return best;
}

/** Best average power (watts) per standard duration; empty when the workout has no power. */
export function powerCurve(elapsed: Float64Array | undefined, power: Float64Array | undefined, durations: readonly number[] = POWER_DURATIONS_S): Record<string, number> {
  if (!elapsed || !power || !power.some((value) => !Number.isNaN(value))) return {};
  const perSecond = powerPerSecond(elapsed, power, Math.max(...durations));
  // Too long to resample: no curve, rather than a failed import.
  return perSecond ? bestAverages(perSecond, durations) : {};
}

/** Cumulative distance against wall-clock time, from the distance stream or, without one, from speed. */
function distanceTrack(streams: Streams, maxSpeedMps: number): { t: number[]; d: number[] } {
  const elapsed = streams.elapsed_s;
  const t: number[] = [];
  const d: number[] = [];
  if (!elapsed) return { t, d };
  const distance = streams.distance;
  const speed = streams.speed;
  let total = 0;
  if (distance) {
    let last = NaN;
    for (let i = 0; i < elapsed.length; i++) {
      const raw = distance[i]!;
      if (Number.isNaN(raw)) continue;
      if (Number.isNaN(last)) {
        last = raw;
        t.push(elapsed[i]!);
        d.push(0);
        continue;
      }
      const dt = elapsed[i]! - t.at(-1)!;
      if (!(dt > 0)) continue;
      const step = raw - last;
      last = raw;
      // A distance that drops was reset by the device; a step faster than the sport allows is a glitch.
      if (step > 0 && step / dt <= maxSpeedMps) total += step;
      t.push(elapsed[i]!);
      d.push(total);
    }
    return { t, d };
  }
  if (!speed) return { t, d };
  for (let i = 0; i < elapsed.length; i++) {
    if (i > 0) {
      const dt = elapsed[i]! - elapsed[i - 1]!;
      if (!(dt > 0)) continue;
      const mps = speed[i - 1]!;
      if (dt <= PAUSE_GAP_S && !Number.isNaN(mps) && mps > 0 && mps <= maxSpeedMps) total += mps * dt;
    }
    t.push(elapsed[i]!);
    d.push(total);
  }
  return { t, d };
}

/** Shortest wall-clock time (seconds) in which each distance was covered, keyed by the distance in metres. */
export function bestTimes(track: { t: number[]; d: number[] }, distances: readonly number[]): Record<string, number> {
  const { t, d } = track;
  const best: Record<string, number> = {};
  for (const distance of distances) {
    if (d.length < 2 || d.at(-1)! < distance) continue;
    let shortest = Infinity;
    let i = 0;
    for (let j = 1; j < d.length; j++) {
      const target = d[j]! - distance;
      if (target < 0) continue;
      // The latest sample at or before the point `distance` metres back; the start lies between it and the next.
      while (i + 1 < j && d[i + 1]! <= target) i++;
      const span = d[i + 1]! - d[i]!;
      const startAt = span > 0 ? t[i]! + ((target - d[i]!) / span) * (t[i + 1]! - t[i]!) : t[i]!;
      const time = t[j]! - startAt;
      if (time > 0 && time < shortest) shortest = time;
    }
    if (Number.isFinite(shortest)) best[String(distance)] = Math.round(shortest * 10) / 10;
  }
  return best;
}

/** Best time (seconds) per standard distance; empty when the workout has neither distance nor speed. */
export function paceCurve(streams: Streams, sport: string, distances: readonly number[] = PACE_DISTANCES_M): Record<string, number> {
  return bestTimes(distanceTrack(streams, MAX_SPEED_MPS[sport] ?? DEFAULT_MAX_SPEED_MPS), distances);
}

/** Durations for best average heart rate: one minute (close to the maximum) and twenty minutes (a threshold effort). */
export const HR_DURATIONS_S = [60, 1200] as const;
const MAX_PLAUSIBLE_HR_BPM = 240;

/**
 * Best average heart rate (bpm) per duration. Pauses and missing readings count
 * as zero, as for power, so a gap can only lower a best, never raise it; the
 * one-minute average smooths single-sample spikes from optical sensors.
 */
export function heartRateCurve(elapsed: Float64Array | undefined, heartRate: Float64Array | undefined, durations: readonly number[] = HR_DURATIONS_S): Record<string, number> {
  if (!elapsed || !heartRate) return {};
  const plausible = heartRate.map((bpm) => (bpm > MAX_PLAUSIBLE_HR_BPM ? Number.NaN : bpm));
  return powerCurve(elapsed, plausible, durations);
}

export interface WorkoutCurves {
  /** Best average watts by duration in seconds. */
  powerW: Record<string, number>;
  /** Best time in seconds by distance in metres. */
  paceS: Record<string, number>;
  /** Best average heart rate by duration in seconds. */
  hrBpm: Record<string, number>;
}

export function computeCurves(streams: Streams, sport: string): WorkoutCurves {
  return { powerW: powerCurve(streams.elapsed_s, streams.power), paceS: paceCurve(streams, sport), hrBpm: heartRateCurve(streams.elapsed_s, streams.heart_rate) };
}
