import { Encoder, Profile } from "@garmin/fitsdk";
import type { StepTarget, WorkoutStep } from "@supabody/shared";
import type { PushableWorkout } from "../providers/types.js";

/**
 * A planned workout as a FIT workout file (file type "workout"), written with
 * Garmin's FIT SDK. Watches and bike computers load it from their NewFiles
 * folder. Fields follow the FIT profile's workout and workout_step messages:
 *  - time in milliseconds, distance in centimetres (the SDK's scale for the
 *    generic duration field is 1, so the scaling is done here);
 *  - custom heart-rate targets are bpm + 100 and custom power targets are
 *    watts + 1000 (values below those offsets mean percent of max HR / FTP);
 *  - custom speed targets are metres per second × 1000;
 *  - a repeat is a step of its own that points back at the first step of the
 *    block and carries the number of rounds.
 */

const SPORTS = new Set(["running", "cycling", "swimming", "walking", "hiking", "rowing", "training", "fitness_equipment", "cross_country_skiing", "e_biking", "hiit", "generic"]);
const INTENSITY: Record<NonNullable<WorkoutStep["intensity"]>, string> = { warmup: "warmup", active: "active", recovery: "recovery", rest: "rest", cooldown: "cooldown" };

interface FitStep {
  wktStepName?: string;
  notes?: string;
  intensity?: string;
  durationType: string;
  durationValue?: number;
  targetType: string;
  targetValue?: number;
  customTargetValueLow?: number;
  customTargetValueHigh?: number;
}

function targetFields(target: StepTarget | undefined, workout: PushableWorkout, warn: (text: string) => void): Pick<FitStep, "targetType" | "targetValue" | "customTargetValueLow" | "customTargetValueHigh"> {
  const open = { targetType: "open", targetValue: 0 };
  if (!target) return open;
  const high = target.high ?? target.low;
  const { thresholds } = workout;
  switch (target.metric) {
    case "power":
      if (target.unit === "zone") {
        if (high !== target.low) warn("a range of power zones was sent as the lower zone");
        return { targetType: "power", targetValue: target.low };
      }
      // Percent of FTP is written as is (0–1000); watts are offset by 1000.
      if (target.unit === "percent_threshold") return { targetType: "power", targetValue: 0, customTargetValueLow: Math.round(target.low), customTargetValueHigh: Math.round(high) };
      return { targetType: "power", targetValue: 0, customTargetValueLow: Math.round(target.low) + 1000, customTargetValueHigh: Math.round(high) + 1000 };
    case "heart_rate":
      if (target.unit === "zone") {
        if (high !== target.low) warn("a range of heart-rate zones was sent as the lower zone");
        return { targetType: "heartRate", targetValue: target.low };
      }
      if (target.unit === "percent_threshold") {
        // FIT has percent of maximum heart rate only, so threshold percentages become beats per minute.
        if (!thresholds.thresholdHrBpm) {
          warn("a heart-rate target in percent of threshold was left out, because no threshold heart rate is set");
          return open;
        }
        return { targetType: "heartRate", targetValue: 0, customTargetValueLow: Math.round((target.low / 100) * thresholds.thresholdHrBpm) + 100, customTargetValueHigh: Math.round((high / 100) * thresholds.thresholdHrBpm) + 100 };
      }
      return { targetType: "heartRate", targetValue: 0, customTargetValueLow: Math.round(target.low) + 100, customTargetValueHigh: Math.round(high) + 100 };
    case "pace": {
      if (target.unit === "zone") {
        if (high !== target.low) warn("a range of pace zones was sent as the lower zone");
        return { targetType: "speed", targetValue: target.low };
      }
      let low = target.low;
      let top = high;
      if (target.unit === "percent_threshold") {
        if (!thresholds.thresholdPaceMps) {
          warn("a pace target in percent of threshold was left out, because no threshold pace is set");
          return open;
        }
        low = (target.low / 100) * thresholds.thresholdPaceMps;
        top = (high / 100) * thresholds.thresholdPaceMps;
      }
      return { targetType: "speed", targetValue: 0, customTargetValueLow: Math.round(low * 1000), customTargetValueHigh: Math.round(top * 1000) };
    }
    case "cadence":
      return { targetType: "cadence", targetValue: 0, customTargetValueLow: Math.round(target.low), customTargetValueHigh: Math.round(high) };
    case "rpe":
      warn("an effort (RPE) target was put in the step's notes, because FIT workouts have no RPE target");
      return open;
  }
}

function durationFields(step: WorkoutStep, warn: (text: string) => void): Pick<FitStep, "durationType" | "durationValue"> {
  switch (step.endType) {
    case "time":
      return { durationType: "time", durationValue: Math.round(step.endValue! * 1000) };
    case "distance":
      return { durationType: "distance", durationValue: Math.round(step.endValue! * 100) };
    case "reps":
      return { durationType: "reps", durationValue: Math.round(step.endValue!) };
    case "lap_button":
      return { durationType: "open" };
    case "open":
      // FIT's "open" duration ends on the lap button; there is no step without an end.
      warn("an open-ended step ends on the lap button");
      return { durationType: "open" };
  }
}

/** Encodes the workout. Throws when it has no steps: an unstructured workout has nothing a device could follow. */
export function encodeWorkoutFit(workout: PushableWorkout): { file: Buffer; warnings: string[] } {
  if (!workout.blocks?.length) throw new Error("This workout has no steps");
  const warnings = new Set<string>();
  const steps: FitStep[] = [];
  let number = 0;
  for (const block of workout.blocks) {
    const first = steps.length;
    for (const step of block.steps) {
      number++;
      const warn = (text: string) => warnings.add(`Step ${number}${step.name ? ` (${step.name})` : ""}: ${text}.`);
      const targets = step.targets ?? [];
      const main = targets[0];
      if (targets.length > 1) warn("only the first target was written, because a FIT step has one target; the others are in the notes");
      const extra = [...targets.slice(1), ...(main?.metric === "rpe" ? [main] : [])].map((target) => `${target.metric.replace("_", " ")} ${target.low}${target.high !== undefined && target.high !== target.low ? `-${target.high}` : ""}`);
      const strength = step.strength ? [step.strength.exercise, step.strength.weightKg !== undefined ? `${step.strength.weightKg} kg` : null].filter(Boolean).join(", ") : null;
      const swim = step.swim ? [step.swim.stroke, ...(step.swim.equipment ?? [])].filter(Boolean).join(", ").replaceAll("_", " ") : null;
      const notes = [strength, swim, ...extra, step.notes].filter(Boolean).join(". ");
      steps.push({
        ...(step.name ?? step.strength?.exercise ? { wktStepName: (step.name ?? step.strength!.exercise).slice(0, 40) } : {}),
        ...(notes ? { notes: notes.slice(0, 200) } : {}),
        intensity: INTENSITY[step.intensity ?? "active"],
        ...durationFields(step, warn),
        ...targetFields(main, workout, warn),
      });
    }
    const rounds = block.repeat ?? 1;
    if (rounds > 1) steps.push({ durationType: "repeatUntilStepsCmplt", durationValue: first, targetType: "open", targetValue: rounds });
  }

  const sdk = new Encoder();
  const write = (mesgNum: number, mesg: Record<string, unknown>) => sdk.onMesg(mesgNum, mesg as never);
  write(Profile.MesgNum.FILE_ID!, { type: "workout", manufacturer: "development", product: 0, serialNumber: 1, timeCreated: new Date() });
  write(Profile.MesgNum.WORKOUT!, {
    wktName: workout.name.slice(0, 60),
    sport: SPORTS.has(workout.sport) ? workout.sport.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()) : "generic",
    numValidSteps: steps.length,
  });
  steps.forEach((step, messageIndex) => write(Profile.MesgNum.WORKOUT_STEP!, { messageIndex, ...step }));
  return { file: Buffer.from(sdk.close()), warnings: [...warnings] };
}
