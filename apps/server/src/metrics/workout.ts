
/** Gaps longer than this between samples are treated as pauses, not as time spent. */
const MAX_SAMPLE_GAP_S = 10;

export interface Thresholds {
  ftpW: number | null;
  thresholdHrBpm: number | null;
  maxHrBpm: number | null;
  restingHrBpm: number | null;
  hrZoneBoundsBpm: number[] | null;
  powerZoneBoundsW: number[] | null;
  /** Threshold running speed, for pace-based load. Optional so older callers need not pass it. */
  thresholdPaceMps?: number | null;
  /** Sex from the profile: sets the weighting of the heart-rate load model. Null = between the two. */
  sex?: "female" | "male" | "intersex" | null;
}

/** Seconds each sample stands for: the time until the next sample, capped at the pause threshold. */
function sampleDurations(elapsed: Float64Array): Float64Array {
  const durations = new Float64Array(elapsed.length);
  for (let i = 0; i < elapsed.length; i++) {
    const next = i + 1 < elapsed.length ? elapsed[i + 1]! - elapsed[i]! : 1;
    durations[i] = next > 0 && next <= MAX_SAMPLE_GAP_S ? next : next > MAX_SAMPLE_GAP_S ? 0 : 1;
  }
  return durations;
}

export interface StreamStats {
  avg: number | null;
  max: number | null;
}

/** Time-weighted average and maximum of a channel, ignoring missing readings and pauses. */
export function channelStats(elapsed: Float64Array, values: Float64Array | undefined, options: { skipZero?: boolean } = {}): StreamStats {
  if (!values) return { avg: null, max: null };
  const durations = sampleDurations(elapsed);
  let weighted = 0;
  let time = 0;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (Number.isNaN(value) || (options.skipZero && value === 0)) continue;
    weighted += value * durations[i]!;
    time += durations[i]!;
    if (value > max) max = value;
  }
  return { avg: time > 0 ? weighted / time : null, max: Number.isFinite(max) ? max : null };
}

/** Time actually recorded: the sum of sample durations, excluding pauses. */
export function recordedSeconds(elapsed: Float64Array): number {
  let total = 0;
  for (const duration of sampleDurations(elapsed)) total += duration;
  return total;
}

/** Total climb and descent from the altitude stream, ignoring changes under 1 m as sensor noise. */
export function elevationChange(altitude: Float64Array | undefined): { gainM: number; lossM: number } | null {
  if (!altitude) return null;
  let reference = NaN;
  let gain = 0;
  let loss = 0;
  for (const value of altitude) {
    if (Number.isNaN(value)) continue;
    if (Number.isNaN(reference)) {
      reference = value;
      continue;
    }
    const delta = value - reference;
    if (delta >= 1) {
      gain += delta;
      reference = value;
    } else if (delta <= -1) {
      loss -= delta;
      reference = value;
    }
  }
  return Number.isNaN(reference) ? null : { gainM: gain, lossM: loss };
}

/** Power resampled to one value per second; missing readings and pauses count as zero watts. */
function powerPerSecond(elapsed: Float64Array, power: Float64Array): Float64Array {
  const durations = sampleDurations(elapsed);
  const seconds: number[] = [];
  for (let i = 0; i < power.length; i++) {
    const watts = Number.isNaN(power[i]!) ? 0 : power[i]!;
    const repeat = Math.max(1, Math.round(durations[i]!));
    if (durations[i] === 0) continue;
    for (let j = 0; j < repeat; j++) seconds.push(watts);
  }
  return Float64Array.from(seconds);
}

/**
 * Normalized power: the fourth root of the mean fourth power of the 30-second
 * rolling average. Null when there is under five minutes of power data.
 */
export function normalizedPower(elapsed: Float64Array, power: Float64Array | undefined): number | null {
  if (!power) return null;
  const perSecond = powerPerSecond(elapsed, power);
  if (perSecond.length < 300) return null;
  let window = 0;
  let sumFourth = 0;
  let count = 0;
  for (let i = 0; i < perSecond.length; i++) {
    window += perSecond[i]!;
    if (i >= 30) window -= perSecond[i - 30]!;
    if (i >= 29) {
      sumFourth += (window / 30) ** 4;
      count++;
    }
  }
  return count ? (sumFourth / count) ** 0.25 : null;
}

/** Work done in kilojoules. */
export function workKj(elapsed: Float64Array, power: Float64Array | undefined): number | null {
  if (!power) return null;
  const durations = sampleDurations(elapsed);
  let joules = 0;
  let any = false;
  for (let i = 0; i < power.length; i++) {
    if (Number.isNaN(power[i]!)) continue;
    joules += power[i]! * durations[i]!;
    any = true;
  }
  return any ? joules / 1000 : null;
}

/** Seconds spent in each zone. `bounds` are the upper limits of every zone but the last. */
export function zoneSeconds(elapsed: Float64Array, values: Float64Array | undefined, bounds: number[] | null): number[] | null {
  if (!values || !bounds || bounds.length === 0) return null;
  const durations = sampleDurations(elapsed);
  const zones = new Array<number>(bounds.length + 1).fill(0);
  let any = false;
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (Number.isNaN(value)) continue;
    let zone = bounds.findIndex((bound) => value <= bound);
    if (zone === -1) zone = bounds.length;
    zones[zone]! += durations[i]!;
    any = true;
  }
  return any ? zones.map((seconds) => Math.round(seconds)) : null;
}

/** Threshold heart rate, or an estimate of 90 % of maximum when only the maximum is known. */
export function effectiveThresholdHr(t: Thresholds): number | null {
  return t.thresholdHrBpm ?? (t.maxHrBpm ? t.maxHrBpm * 0.9 : null);
}

/** Five heart-rate zones as fractions of threshold heart rate (Friel), unless the user set their own. */
export function hrZoneBounds(t: Thresholds): number[] | null {
  if (t.hrZoneBoundsBpm?.length) return t.hrZoneBoundsBpm;
  const threshold = effectiveThresholdHr(t);
  return threshold ? [0.81, 0.89, 0.93, 0.99].map((fraction) => Math.round(threshold * fraction)) : null;
}

/** Seven power zones as fractions of FTP (Coggan), unless the user set their own. */
export function powerZoneBounds(t: Thresholds): number[] | null {
  if (t.powerZoneBoundsW?.length) return t.powerZoneBoundsW;
  return t.ftpW ? [0.55, 0.75, 0.9, 1.05, 1.2, 1.5].map((fraction) => Math.round(t.ftpW! * fraction)) : null;
}

export interface TrainingStress {
  trainingStress: number;
  intensityFactor: number;
  method: "power" | "heart_rate" | "pace" | "effort";
}

/**
 * Training stress from how hard a session felt (session RPE), for workouts
 * nothing else can score: RPE 7 ("hard") counts as threshold, so an hour at
 * RPE 7 is 100. A rough estimate, used only as the last resort.
 */
export function effortStress(durationS: number | null, perceivedEffort: number | null): TrainingStress | null {
  if (!durationS || durationS <= 0 || !perceivedEffort) return null;
  const intensity = perceivedEffort / 7;
  return { trainingStress: (durationS / 3600) * intensity * intensity * 100, intensityFactor: intensity, method: "effort" };
}

/** Sports whose load can be estimated from pace against the threshold running speed. */
const PACE_SPORTS = new Set(["running"]);

/** Banister's weighting factor for TRIMP: 1.92 for men, 1.67 for women. */
function trimpFactor(sex: Thresholds["sex"]): number {
  return sex === "male" ? 1.92 : sex === "female" ? 1.67 : 1.795;
}

/**
 * Heart-rate training stress from the time spent at each heart rate (HRSS, as
 * used by Elevate and Intervals.icu): Banister TRIMP, scaled so that one hour
 * at threshold heart rate is 100. Needs resting, threshold and maximum heart rate.
 */
export function heartRateStress(elapsed: Float64Array, heartRate: Float64Array | undefined, t: Thresholds): number | null {
  const threshold = effectiveThresholdHr(t);
  const rest = t.restingHrBpm;
  const max = t.maxHrBpm;
  if (!heartRate || !threshold || !rest || !max || max <= rest || threshold <= rest) return null;
  const k = trimpFactor(t.sex);
  const weight = (bpm: number) => {
    const reserve = Math.min(1, Math.max(0, (bpm - rest) / (max - rest)));
    return reserve * 0.64 * Math.exp(k * reserve);
  };
  const durations = sampleDurations(elapsed);
  let trimp = 0;
  let counted = 0;
  for (let i = 0; i < heartRate.length; i++) {
    const bpm = heartRate[i]!;
    if (Number.isNaN(bpm) || bpm <= 0) continue;
    trimp += (durations[i]! / 60) * weight(bpm);
    counted += durations[i]!;
  }
  if (counted < 60) return null;
  return (trimp / (60 * weight(threshold))) * 100;
}

/**
 * Training stress for one workout: 100 points equal one hour at threshold.
 * In order of preference: power (normalized power against FTP); heart rate
 * from the stream (time at each heart rate); heart rate from the average
 * alone; pace for running (average moving speed against threshold speed).
 * Null when none can be computed.
 */
export function trainingStress(input: {
  durationS: number | null;
  normalizedPowerW: number | null;
  avgHrBpm: number | null;
  thresholds: Thresholds;
  sport?: string | null;
  avgSpeedMps?: number | null;
  elapsed?: Float64Array;
  heartRate?: Float64Array;
}): TrainingStress | null {
  const { durationS, normalizedPowerW, avgHrBpm, thresholds } = input;
  if (!durationS || durationS <= 0) return null;
  const hours = durationS / 3600;
  const fromIntensity = (intensity: number, method: TrainingStress["method"]): TrainingStress => ({
    trainingStress: hours * intensity * intensity * 100,
    intensityFactor: intensity,
    method,
  });
  if (normalizedPowerW && thresholds.ftpW) return fromIntensity(normalizedPowerW / thresholds.ftpW, "power");
  if (input.elapsed && input.heartRate) {
    const stress = heartRateStress(input.elapsed, input.heartRate, thresholds);
    if (stress !== null) return { trainingStress: stress, intensityFactor: Math.sqrt(stress / hours / 100), method: "heart_rate" };
  }
  const thresholdHr = effectiveThresholdHr(thresholds);
  if (avgHrBpm && thresholdHr) {
    const rest = thresholds.restingHrBpm ?? 0;
    if (thresholdHr > rest) return fromIntensity(Math.max(0, (avgHrBpm - rest) / (thresholdHr - rest)), "heart_rate");
  }
  if (input.sport && PACE_SPORTS.has(input.sport) && input.avgSpeedMps && thresholds.thresholdPaceMps) {
    return fromIntensity(input.avgSpeedMps / thresholds.thresholdPaceMps, "pace");
  }
  return null;
}

/**
 * How much of a workout's training stress counts towards fitness (CTL) and
 * fatigue (ATL), by sport and sub-sport. Activities not listed count fully.
 * Mobility work adds neither; strength work tires but does not build
 * endurance fitness (the defaults Intervals.icu uses).
 */
const LOAD_SHARES: Record<string, { fitness: number; fatigue: number }> = {
  "training/strength_training": { fitness: 0, fatigue: 1 },
  "training/yoga": { fitness: 0, fatigue: 0 },
  "training/pilates": { fitness: 0, fatigue: 0 },
  "training/flexibility_training": { fitness: 0, fatigue: 0 },
  "training/breathing": { fitness: 0, fatigue: 0 },
  meditation: { fitness: 0, fatigue: 0 },
};

export function loadShare(sport: string, subSport: string | null | undefined): { fitness: number; fatigue: number } {
  return LOAD_SHARES[`${sport}/${subSport ?? "generic"}`] ?? LOAD_SHARES[sport] ?? { fitness: 1, fatigue: 1 };
}
