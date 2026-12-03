/**
 * Threshold suggestions: when recent workouts show the user's settings are out
 * of date, so zones and training load stay right without the user knowing what
 * a threshold is. The assistant explains a suggestion and applies it with
 * set_athlete_settings only after the user agrees.
 *
 * Only increases are suggested. A best effort in training shows what someone
 * can at least do; a weaker one does not show that they got less fit.
 */
export interface BestEffortRef {
  value: number;
  activityId: string;
  date: string;
}

export interface RecentBests {
  /** Best one-minute average heart rate, any sport. */
  hr60s?: BestEffortRef;
  /** Best twenty-minute average heart rate, any sport. */
  hr20m?: BestEffortRef;
  /** Best twenty-minute average power on the bike. */
  power20m?: BestEffortRef;
  /** Fastest 5 km and 10 km running times, in seconds. */
  run5kS?: BestEffortRef;
  run10kS?: BestEffortRef;
}

export interface CurrentThresholds {
  ftpW: number | null;
  thresholdHrBpm: number | null;
  maxHrBpm: number | null;
  thresholdPaceMps: number | null;
}

export interface ThresholdSuggestion {
  field: "maxHrBpm" | "thresholdHrBpm" | "ftpW" | "thresholdPaceMps";
  current: number | null;
  suggested: number;
  reason: string;
  basedOn: { activityId: string; date: string };
}

/** Minimum gains worth bringing up, so small day-to-day noise does not create suggestions. */
const MIN_HR_GAIN_BPM = 3;
const MIN_FTP_GAIN = 0.03;
const MIN_PACE_GAIN = 0.02;

const paceText = (mps: number) => {
  const secondsPerKm = Math.round(1000 / mps);
  return `${Math.floor(secondsPerKm / 60)}:${String(secondsPerKm % 60).padStart(2, "0")} /km`;
};

export function suggestThresholds(current: CurrentThresholds, bests: RecentBests): ThresholdSuggestion[] {
  const suggestions: ThresholdSuggestion[] = [];
  const ref = (effort: BestEffortRef) => ({ activityId: effort.activityId, date: effort.date });

  const maxHr = bests.hr60s ? Math.round(bests.hr60s.value) : null;
  if (bests.hr60s && maxHr !== null && maxHr >= (current.maxHrBpm ?? 0) + (current.maxHrBpm ? MIN_HR_GAIN_BPM : 0)) {
    suggestions.push({
      field: "maxHrBpm",
      current: current.maxHrBpm,
      suggested: maxHr,
      reason: current.maxHrBpm
        ? `Heart rate averaged ${maxHr} bpm for a full minute on ${bests.hr60s.date}, above the maximum of ${current.maxHrBpm} on record.`
        : `No maximum heart rate is set; the highest one-minute average recently was ${maxHr} bpm on ${bests.hr60s.date}. The true maximum is likely a little higher.`,
      basedOn: ref(bests.hr60s),
    });
  }

  // A twenty-minute hard effort averages about 5 % above threshold heart rate (Friel's field test).
  if (bests.hr20m) {
    const estimate = Math.round(bests.hr20m.value * 0.95);
    const ceiling = maxHr ?? current.maxHrBpm;
    const known = current.thresholdHrBpm;
    if ((ceiling === null || estimate < ceiling) && (known === null || estimate >= known + MIN_HR_GAIN_BPM)) {
      suggestions.push({
        field: "thresholdHrBpm",
        current: known,
        suggested: estimate,
        reason:
          `Heart rate averaged ${Math.round(bests.hr20m.value)} bpm over 20 minutes on ${bests.hr20m.date}, which points to a threshold of about ${estimate} bpm (95 % of that)` +
          (known === null ? ". If that was not a hard, steady effort, the real threshold is higher." : `, above the ${known} on record.`),
        basedOn: ref(bests.hr20m),
      });
    }
  }

  // FTP is about 95 % of the best twenty-minute power.
  if (bests.power20m) {
    const estimate = Math.round(bests.power20m.value * 0.95);
    if (current.ftpW === null || estimate >= current.ftpW * (1 + MIN_FTP_GAIN)) {
      suggestions.push({
        field: "ftpW",
        current: current.ftpW,
        suggested: estimate,
        reason: `The best 20-minute power on the bike was ${Math.round(bests.power20m.value)} W on ${bests.power20m.date}; 95 % of that is ${estimate} W${current.ftpW ? `, above the FTP of ${current.ftpW} W on record` : ""}.`,
        basedOn: ref(bests.power20m),
      });
    }
  }

  // Threshold running speed is close to one-hour race pace: a little slower than 10 km pace, clearly slower than 5 km pace.
  const fromTen = bests.run10kS ? { speed: (10_000 / bests.run10kS.value) * 0.97, effort: bests.run10kS, label: "10 km" } : null;
  const fromFive = bests.run5kS ? { speed: (5000 / bests.run5kS.value) * 0.93, effort: bests.run5kS, label: "5 km" } : null;
  const pace = [fromTen, fromFive].filter((candidate) => candidate !== null).sort((a, b) => b.speed - a.speed)[0];
  if (pace && (current.thresholdPaceMps === null || pace.speed >= current.thresholdPaceMps * (1 + MIN_PACE_GAIN))) {
    const minutes = Math.floor(pace.effort.value / 60);
    const seconds = String(Math.round(pace.effort.value % 60)).padStart(2, "0");
    suggestions.push({
      field: "thresholdPaceMps",
      current: current.thresholdPaceMps,
      suggested: Number(pace.speed.toFixed(3)),
      reason: `The fastest ${pace.label} was ${minutes}:${seconds} on ${pace.effort.date}, which points to a threshold pace of about ${paceText(pace.speed)}${current.thresholdPaceMps ? ` (now ${paceText(current.thresholdPaceMps)})` : ""}.`,
      basedOn: ref(pace.effort),
    });
  }
  return suggestions;
}
