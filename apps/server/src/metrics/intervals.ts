import { powerPerSecond } from "./curves.js";

/**
 * A one-line description of what a workout was ("6×5 min hard, 2 min easy",
 * "steady 45 min easy"), so an assistant can compare done with planned and see
 * patterns without reading streams.
 *
 * The signal is power when there is any, else speed for runs, else heart rate.
 * Hard stretches are those above a cut: a share of the user's threshold when it
 * is known, else a margin above the workout's own typical value. Short dips are
 * bridged and short spikes ignored, so a few seconds at a traffic light do not
 * split an interval.
 */
export type IntervalSignal = "power" | "pace" | "heart_rate";

export interface WorkInterval {
  startS: number;
  durationS: number;
  /** Average of the signal over the interval: watts, metres per second or bpm. */
  avg: number;
}

export interface WorkoutShape {
  summary: string;
  signal: IntervalSignal;
  intervals: WorkInterval[];
}

const SETTINGS: Record<IntervalSignal, { smoothS: number; minHardS: number; bridgeS: number; thresholdCut: number; relativeCut: number }> = {
  // Power is spiky: smooth more, and allow shorter efforts.
  power: { smoothS: 30, minHardS: 45, bridgeS: 20, thresholdCut: 0.88, relativeCut: 1.15 },
  pace: { smoothS: 20, minHardS: 45, bridgeS: 20, thresholdCut: 0.9, relativeCut: 1.1 },
  // Heart rate lags and is smooth already; it needs longer efforts to show.
  heart_rate: { smoothS: 10, minHardS: 90, bridgeS: 30, thresholdCut: 0.94, relativeCut: 1.07 },
};

/** Running mean over a centred window. */
function smooth(values: Float64Array, windowS: number): Float64Array {
  const half = Math.floor(windowS / 2);
  const prefix = new Float64Array(values.length + 1);
  for (let i = 0; i < values.length; i++) prefix[i + 1] = prefix[i]! + values[i]!;
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const from = Math.max(0, i - half);
    const to = Math.min(values.length, i + half + 1);
    out[i] = (prefix[to]! - prefix[from]!) / (to - from);
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

export function duration(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds / 5) * 5} s`;
  const minutes = seconds / 60;
  return `${minutes < 10 ? Math.round(minutes * 2) / 2 : Math.round(minutes)} min`;
}

/**
 * Where moderate, hard and very hard begin, as shares of the threshold. Heart rate
 * moves in a narrow band: an easy run sits at 85–89 % of threshold heart rate
 * (Friel's zone 2), so it needs its own scale, as does running speed.
 */
const INTENSITY_BANDS: Record<IntervalSignal, [moderate: number, hard: number, veryHard: number]> = {
  power: [0.75, 0.9, 1.05],
  pace: [0.86, 0.94, 1.03],
  heart_rate: [0.9, 0.95, 1.0],
};

function intensityWord(ratio: number, signal: IntervalSignal): string {
  const [moderate, hard, veryHard] = INTENSITY_BANDS[signal];
  return ratio >= veryHard ? "very hard" : ratio >= hard ? "hard" : ratio >= moderate ? "moderate" : "easy";
}

/**
 * The shape of one workout, or null when there is nothing to read it from
 * (no streams, or less than five minutes of data).
 */
export function workoutShape(input: { elapsed: Float64Array; values: Float64Array; signal: IntervalSignal; threshold: number | null }): WorkoutShape | null {
  const { signal } = input;
  const settings = SETTINGS[signal];
  const perSecond = powerPerSecond(input.elapsed, input.values, 60);
  if (!perSecond || perSecond.length < 300) return null;
  const moving = Array.from(perSecond).filter((value) => value > 0);
  if (moving.length < 300) return null;
  const smoothed = smooth(perSecond, settings.smoothS);
  const typical = median(moving);
  const cut = input.threshold ? input.threshold * settings.thresholdCut : typical * settings.relativeCut;

  // Hard stretches, with short dips bridged and short spikes dropped.
  const raw: Array<[number, number]> = [];
  let start = -1;
  for (let i = 0; i <= smoothed.length; i++) {
    const hard = i < smoothed.length && smoothed[i]! >= cut;
    if (hard && start < 0) start = i;
    if (!hard && start >= 0) {
      raw.push([start, i]);
      start = -1;
    }
  }
  const merged: Array<[number, number]> = [];
  for (const stretch of raw) {
    const last = merged.at(-1);
    if (last && stretch[0] - last[1] <= settings.bridgeS) last[1] = stretch[1];
    else merged.push([...stretch]);
  }
  const average = (from: number, to: number) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += perSecond[i]!;
    return sum / (to - from);
  };
  const intervals = merged
    .filter(([from, to]) => to - from >= settings.minHardS)
    .map(([from, to]) => ({ startS: from, durationS: to - from, avg: Number(average(from, to).toFixed(signal === "pace" ? 2 : 0)) }));

  const totalS = moving.length;
  const total = `${Math.round(totalS / 60)} min`;
  const ratio = (value: number) => (input.threshold ? value / input.threshold : null);
  const overall = ratio(average(0, perSecond.length) * (perSecond.length / totalS));
  const hardTime = intervals.reduce((sum, interval) => sum + interval.durationS, 0);
  // Stretches found above the cut are at least "hard", whatever their average.
  const hardFloor = INTENSITY_BANDS[signal][1];

  let summary: string;
  if (intervals.length === 0) {
    summary = `steady ${total}${overall === null ? "" : ` ${intensityWord(overall, signal)}`}`;
  } else if (intervals.length === 1 && hardTime >= totalS * 0.6) {
    summary = `steady ${total} ${overall === null ? "hard" : intensityWord(Math.max(overall, hardFloor), signal)}`;
  } else {
    const hardRatio = ratio(intervals.reduce((sum, interval) => sum + interval.avg * interval.durationS, 0) / hardTime);
    const word = hardRatio === null ? "hard" : intensityWord(Math.max(hardRatio, hardFloor), signal);
    const lengths = intervals.map((interval) => interval.durationS);
    const shortest = Math.min(...lengths);
    const longest = Math.max(...lengths);
    if (intervals.length === 1) {
      summary = `${duration(longest)} ${word} within ${total}`;
    } else if (longest <= shortest * 1.25) {
      const gaps = intervals.slice(1).map((interval, i) => interval.startS - (intervals[i]!.startS + intervals[i]!.durationS));
      const rest = Math.min(...gaps) * 1.5 >= Math.max(...gaps) ? `, ${duration(median(gaps))} easy` : "";
      summary = `${intervals.length}×${duration(median(lengths))} ${word}${rest} (${total} total)`;
    } else {
      summary = `${intervals.length} ${word} efforts of ${duration(shortest)}–${duration(longest)}, ${duration(hardTime)} in all (${total} total)`;
    }
  }
  return { summary, signal, intervals };
}
