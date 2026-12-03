import { Encoder, Profile } from "@garmin/fitsdk";

export interface FitSet {
  /** FIT exercise category, e.g. "benchPress". Leave out for a rest between sets. */
  category?: string;
  /** Number of the exercise within the category (1 = barbell bench press in benchPress). */
  subtype?: number;
  reps?: number;
  weightKg?: number;
  durationS: number;
}

/** Builds a FIT strength activity as a Garmin watch writes it: `set` messages, a session and no position data. */
export function buildStrengthFit(options: { start: Date; sets: FitSet[]; serial?: number }): Buffer {
  const sdk = new Encoder();
  const encoder = { onMesg: (mesgNum: number, mesg: Record<string, unknown>) => sdk.onMesg(mesgNum, mesg as never) };
  encoder.onMesg(Profile.MesgNum.FILE_ID!, { type: "activity", manufacturer: "garmin", product: 3843, serialNumber: options.serial ?? 3_999_000_222, timeCreated: options.start });
  let t = 0;
  options.sets.forEach((set, index) => {
    const startTime = new Date(options.start.getTime() + t * 1000);
    t += set.durationS;
    encoder.onMesg(Profile.MesgNum.SET!, {
      timestamp: new Date(options.start.getTime() + t * 1000),
      startTime,
      duration: set.durationS,
      setType: set.category ? "active" : "rest",
      messageIndex: index,
      ...(set.category ? { category: [set.category], categorySubtype: [set.subtype ?? 65534] } : {}),
      ...(set.reps === undefined ? {} : { repetitions: set.reps }),
      ...(set.weightKg === undefined ? {} : { weight: set.weightKg }),
    });
  });
  const end = new Date(options.start.getTime() + t * 1000);
  encoder.onMesg(Profile.MesgNum.SESSION!, { timestamp: end, startTime: options.start, totalElapsedTime: t, totalTimerTime: t, sport: "training", subSport: "strengthTraining", totalCalories: 210 });
  encoder.onMesg(Profile.MesgNum.ACTIVITY!, { timestamp: end, numSessions: 1 });
  return Buffer.from(sdk.close());
}
