import type { StepTarget, WorkoutBlock, WorkoutStep } from "@supabody/shared";
import type { PushableWorkout } from "../types.js";

/**
 * Planned workout → Intervals.icu calendar event. The steps go into the event's
 * `description` in Intervals.icu's workout text, which it parses itself and
 * forwards to connected devices (Garmin, Wahoo, …).
 *
 * Only syntax confirmed in Intervals.icu's guide is written: durations
 * (1h2m30s), distances (2km, 500mtr), percent of FTP (95-105%), watts (220w),
 * zones (Z2, Z2 HR, Z2 Pace), percent of threshold heart rate (95% LTHR),
 * percent of threshold pace (78-82% Pace), one absolute pace (5:00/km Pace),
 * cadence (90rpm) and repeat headers (5x). Anything else is rewritten into one
 * of those forms or sent as plain text, and a warning says so.
 */

/** Sport and sub-sport → Intervals.icu activity type. */
function eventType(sport: string, subSport: string): string {
  const bySub: Record<string, string> = {
    "cycling/virtual_activity": "VirtualRide", "cycling/gravel_cycling": "GravelRide", "cycling/mountain": "MountainBikeRide", "cycling/track_cycling": "TrackRide",
    "running/trail": "TrailRun", "running/virtual_activity": "VirtualRun", "swimming/open_water": "OpenWaterSwim", "rowing/indoor_rowing": "VirtualRow",
    "training/strength_training": "WeightTraining", "training/yoga": "Yoga", "training/pilates": "Pilates", "fitness_equipment/elliptical": "Elliptical",
    "fitness_equipment/stair_climbing": "StairStepper",
  };
  const bySport: Record<string, string> = {
    cycling: "Ride", e_biking: "EBikeRide", running: "Run", swimming: "Swim", walking: "Walk", hiking: "Hike", rowing: "Rowing", training: "Workout",
    cross_country_skiing: "NordicSki", alpine_skiing: "AlpineSki", snowboarding: "Snowboard", snowshoeing: "Snowshoe", hiit: "HighIntensityIntervalTraining",
    kayaking: "Kayaking", paddling: "Canoeing", stand_up_paddleboarding: "StandUpPaddling", rock_climbing: "RockClimbing", inline_skating: "InlineSkate",
    ice_skating: "IceSkate", golf: "Golf", soccer: "Soccer", tennis: "Tennis", transition: "Transition",
  };
  return bySub[`${sport}/${subSport}`] ?? bySport[sport] ?? "Other";
}

function durationText(seconds: number): string {
  const total = Math.max(1, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h ? `${h}h` : ""}${m ? `${m}m` : ""}${s ? `${s}s` : ""}`;
}

function distanceText(metres: number): string {
  const rounded = Math.round(metres);
  return rounded >= 1000 && rounded % 100 === 0 ? `${rounded / 1000}km` : `${rounded}mtr`;
}

const range = (low: number, high: number | undefined, digits = 0) => {
  const a = Number(low.toFixed(digits));
  const b = high === undefined ? a : Number(high.toFixed(digits));
  return a === b ? `${a}` : `${a}-${b}`;
};
const mid = (target: StepTarget) => (target.low + (target.high ?? target.low)) / 2;

function paceText(mps: number): string {
  const secondsPerKm = Math.round(1000 / mps);
  return `${Math.floor(secondsPerKm / 60)}:${String(secondsPerKm % 60).padStart(2, "0")}/km Pace`;
}

/** The target in workout text, or null with the reason it cannot be written. */
function targetText(target: StepTarget, workout: PushableWorkout): { text: string | null; warning?: string } {
  const { thresholds } = workout;
  const asPercent = (threshold: number) => range((target.low / threshold) * 100, target.high === undefined ? undefined : (target.high / threshold) * 100);
  switch (target.metric) {
    case "power":
      if (target.unit === "zone") return { text: `Z${range(target.low, target.high).replace("-", "-Z")}` };
      if (target.unit === "percent_threshold") return { text: `${range(target.low, target.high)}%` };
      if (target.high === undefined || target.high === target.low) return { text: `${Math.round(target.low)}w` };
      if (thresholds.ftpW) return { text: `${asPercent(thresholds.ftpW)}%` };
      return { text: `${Math.round(mid(target))}w`, warning: `a power range of ${range(target.low, target.high)} W was sent as its midpoint, because no FTP is set to express it as a percentage` };
    case "heart_rate":
      if (target.unit === "zone") return { text: `Z${range(target.low, target.high).replace("-", "-Z")} HR` };
      if (target.unit === "percent_threshold") return { text: `${range(target.low, target.high)}% LTHR` };
      if (thresholds.thresholdHrBpm) return { text: `${asPercent(thresholds.thresholdHrBpm)}% LTHR` };
      return { text: null, warning: `a heart-rate target of ${range(target.low, target.high)} bpm was sent as text only, because no threshold heart rate is set to express it as a percentage` };
    case "pace":
      if (target.unit === "zone") return { text: `Z${range(target.low, target.high).replace("-", "-Z")} Pace` };
      if (target.unit === "percent_threshold") return { text: `${range(target.low, target.high)}% Pace` };
      if (target.high === undefined || target.high === target.low) return { text: paceText(target.low) };
      if (thresholds.thresholdPaceMps) return { text: `${asPercent(thresholds.thresholdPaceMps)}% Pace` };
      return { text: paceText(mid(target)), warning: "a pace range was sent as its midpoint, because no threshold pace is set to express it as a percentage" };
    case "cadence":
      return { text: `${range(target.low, target.high)}rpm` };
    case "rpe":
      return { text: null, warning: `an effort (RPE ${range(target.low, target.high, 1)}) target was sent as text, because Intervals.icu has no RPE target` };
  }
}

function describeTarget(target: StepTarget): string {
  const unit = { power: "W", heart_rate: "bpm", pace: "m/s", cadence: "rpm", rpe: "" }[target.metric];
  if (target.metric === "rpe") return `RPE ${range(target.low, target.high, 1)}`;
  if (target.unit === "zone") return `${target.metric.replace("_", " ")} zone ${range(target.low, target.high)}`;
  if (target.unit === "percent_threshold") return `${target.metric.replace("_", " ")} ${range(target.low, target.high)} % of threshold`;
  return `${target.metric.replace("_", " ")} ${range(target.low, target.high, target.metric === "pace" ? 2 : 0)} ${unit}`.trim();
}

/** One line of free text: no line breaks, and never starting like a step. */
const plain = (text: string) => text.replace(/\s+/g, " ").trim().replace(/^-+\s*/, "");

function stepLines(step: WorkoutStep, label: string, workout: PushableWorkout, warnings: string[]): string[] {
  const warn = (text: string) => warnings.push(`${label}: ${text}.`);
  const notes: string[] = [];
  if (step.swim?.stroke) notes.push(step.swim.stroke);
  if (step.swim?.equipment?.length) notes.push(`with ${step.swim.equipment.join(", ").replaceAll("_", " ")}`);

  if (step.endType === "reps" || step.strength) {
    const s = step.strength;
    const parts = [s?.exercise ?? step.name ?? "Exercise", step.endType === "reps" ? `${step.endValue} reps` : step.endType === "time" ? durationText(step.endValue!) : null, s?.weightKg !== undefined ? `${s.weightKg} kg` : null, s?.repsInReserve !== undefined ? `${s.repsInReserve} in reserve` : null];
    warn("strength exercises were sent as text, because Intervals.icu workouts have no sets and repetitions");
    return [plain(`${parts.filter(Boolean).join(", ")}${step.notes ? `. ${step.notes}` : ""}`)];
  }

  let length: string;
  let cue = step.name ?? "";
  if (step.endType === "time") length = durationText(step.endValue!);
  else if (step.endType === "distance") length = distanceText(step.endValue!);
  else {
    const seconds = step.estimatedSeconds ?? 300;
    length = durationText(seconds);
    cue = plain(`Press lap ${cue}`);
    warn(`this step ends ${step.endType === "lap_button" ? "on the lap button" : "when the athlete decides"}; it was sent as a ${durationText(seconds)} step with the cue "Press lap"`);
  }

  const targets = step.targets ?? [];
  const cadence = targets.find((target) => target.metric === "cadence");
  const main = targets.filter((target) => target.metric !== "cadence");
  let mainText: string | null = null;
  for (const [index, target] of main.entries()) {
    if (index > 0) {
      notes.push(describeTarget(target));
      warn(`a second target (${describeTarget(target)}) was sent as text, because a step takes one target plus cadence`);
      continue;
    }
    const written = targetText(target, workout);
    mainText = written.text;
    if (written.warning) warn(written.warning);
    if (written.text === null) notes.push(describeTarget(target));
  }
  if (step.notes) notes.push(step.notes);

  // Text with digits could be read as a duration or target, so it goes on its own line above the step.
  const above = [...(/\d/.test(cue) ? [cue] : []), ...notes].map(plain).filter(Boolean);
  const inline = /\d/.test(cue) ? "" : plain(cue);
  const line = ["-", inline, length, mainText, cadence ? targetText(cadence, workout).text : null].filter(Boolean).join(" ");
  return [...(above.length ? [above.join(". ")] : []), line];
}

function blockHeader(block: WorkoutBlock): string | null {
  const repeat = block.repeat ?? 1;
  // A name ending in something like "4x" would itself be read as a repeat count.
  const name = block.name ? plain(block.name).replace(/\d+\s*x$/i, "").trim() : "";
  const all = (intensity: string) => block.steps.every((step) => step.intensity === intensity);
  const label = name || (all("warmup") ? "Warmup" : all("cooldown") ? "Cooldown" : "");
  if (repeat > 1) return label ? `${label} ${repeat}x` : `${repeat}x`;
  return label || null;
}

/** The workout text for the event's description, and what could not be represented. */
export function workoutText(workout: PushableWorkout): { text: string; warnings: string[] } {
  const warnings: string[] = [];
  const sections: string[] = [];
  if (workout.description) sections.push(workout.description.trim());
  let number = 0;
  for (const block of workout.blocks ?? []) {
    const lines: string[] = [];
    const strengthOnly = block.steps.every((step) => step.endType === "reps" || step.strength);
    const header = blockHeader(block);
    if (strengthOnly && (block.repeat ?? 1) > 1) lines.push(plain(`${block.name ? `${block.name}: ` : ""}${block.repeat} sets of`));
    else if (header) lines.push(header);
    for (const step of block.steps) {
      number++;
      lines.push(...stepLines(step, `Step ${number}${step.name ? ` (${step.name})` : ""}`, workout, warnings));
    }
    sections.push(lines.join("\n"));
  }
  // Each warning once, however many steps it applies to, with the first step it applied to.
  const seen = new Set<string>();
  const unique = warnings.filter((warning) => {
    const key = warning.slice(warning.indexOf(": ") + 2);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // Blank lines around every block: a repeat header needs them.
  return { text: sections.join("\n\n"), warnings: unique };
}

/** The request body for Intervals.icu's event endpoints. */
export function toIntervalsEvent(workout: PushableWorkout): { event: Record<string, unknown>; warnings: string[] } {
  const { text, warnings } = workoutText(workout);
  const structured = Boolean(workout.blocks?.length);
  return {
    event: {
      category: "WORKOUT",
      start_date_local: `${workout.date}T${workout.timeOfDay ?? "00:00"}:00`,
      type: eventType(workout.sport, workout.subSport),
      name: workout.name,
      description: text,
      external_id: workout.id,
      ...(workout.environment ? { indoor: workout.environment === "indoor" } : {}),
      // For structured workouts Intervals.icu works these out from the steps.
      ...(!structured && workout.durationS !== null ? { moving_time: workout.durationS } : {}),
      ...(!structured && workout.load !== null ? { icu_training_load: Math.round(workout.load) } : {}),
      ...(!structured && workout.distanceM !== null ? { distance: workout.distanceM } : {}),
    },
    warnings,
  };
}
