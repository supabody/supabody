import { Decoder, Stream } from "@garmin/fitsdk";
import { type WorkoutBlock, estimateWorkout, workoutStructureSchema } from "@dynadash/shared";
import { describe, expect, it } from "vitest";
import { computeLoadSeries, projectLoadSeries } from "../metrics/load.js";
import { toIntervalsEvent, workoutText } from "../providers/intervals/workout.js";
import type { PushableWorkout } from "../providers/types.js";
import { encodeWorkoutFit } from "./fit.js";
import { type MatchPlanned, type MatchWorkout, matchWorkouts } from "./match.js";
import { compliance } from "./store.js";

const BLOCKS: WorkoutBlock[] = [
  { name: "Warm up", steps: [{ intensity: "warmup", endType: "time", endValue: 600, targets: [{ metric: "power", unit: "percent_threshold", low: 50, high: 65 }] }] },
  {
    name: "Main set",
    repeat: 4,
    steps: [
      { name: "Threshold", endType: "time", endValue: 480, targets: [{ metric: "power", unit: "percent_threshold", low: 95, high: 105 }, { metric: "cadence", unit: "absolute", low: 90, high: 95 }] },
      { name: "Easy", intensity: "recovery", endType: "time", endValue: 180, targets: [{ metric: "power", unit: "percent_threshold", low: 55 }] },
    ],
  },
  { steps: [{ intensity: "cooldown", endType: "time", endValue: 600, targets: [{ metric: "power", unit: "zone", low: 1 }] }] },
];

const workout = (overrides: Partial<PushableWorkout> = {}): PushableWorkout => ({
  id: "11111111-1111-4111-8111-111111111111", name: "Threshold 4 x 8", description: null, sport: "cycling", subSport: "generic", environment: null,
  date: "2026-12-05", timeOfDay: null, durationS: 3840, distanceM: null, load: 70, blocks: BLOCKS, thresholds: { ftpW: 250, thresholdHrBpm: 165, thresholdPaceMps: 4 }, ...overrides,
});

describe("step schema and estimates", () => {
  it("rejects steps that contradict themselves", () => {
    const bad = (step: unknown) => workoutStructureSchema.safeParse([{ steps: [step] }]).success;
    expect(bad({ endType: "time" })).toBe(false);
    expect(bad({ endType: "lap_button", endValue: 5 })).toBe(false);
    expect(bad({ endType: "time", endValue: 60, targets: [{ metric: "power", unit: "absolute", low: 200, high: 150 }] })).toBe(false);
    expect(bad({ endType: "time", endValue: 60, targets: [{ metric: "cadence", unit: "zone", low: 2 }] })).toBe(false);
    expect(bad({ endType: "time", endValue: 60, targets: [{ metric: "rpe", unit: "absolute", low: 12 }] })).toBe(false);
    expect(workoutStructureSchema.safeParse(BLOCKS).success).toBe(true);
  });

  it("estimates duration and training stress from the steps", () => {
    const estimate = estimateWorkout(BLOCKS, { ftpW: 250 });
    expect(estimate.durationS).toBe(600 + 4 * (480 + 180) + 600);
    expect(estimate.distanceM).toBeNull();
    // 32 min at threshold = 53, plus easy riding around it.
    expect(estimate.load).toBeGreaterThan(60);
    expect(estimate.load).toBeLessThan(80);
  });

  it("leaves the duration unknown when a step has no known length, and uses pace for distance steps", () => {
    expect(estimateWorkout([{ steps: [{ endType: "lap_button" }] }]).durationS).toBeNull();
    expect(estimateWorkout([{ steps: [{ endType: "lap_button" }] }]).load).toBeNull();
    const run = estimateWorkout([{ repeat: 5, steps: [{ endType: "distance", endValue: 1000, targets: [{ metric: "pace", unit: "absolute", low: 4 }] }] }]);
    expect(run).toMatchObject({ durationS: 1250, distanceM: 5000 });
  });

  it("gives compliance only where both sides are known", () => {
    expect(compliance({ durationS: 3600, distanceM: null, load: 80 }, { durationS: 3300, distanceM: 30000, load: null })).toEqual({ durationPct: 92, distancePct: null, loadPct: null });
  });
});

describe("matching completed to planned", () => {
  const planned = (id: string, date: string, extra: Partial<MatchPlanned> = {}): MatchPlanned => ({ id, date, sport: "running", timeOfDay: null, durationS: 3600, status: "planned", manualEventId: null, ...extra });
  const done = (id: string, date: string, extra: Partial<MatchWorkout> = {}): MatchWorkout => ({ id, date, sport: "running", startMinute: 8 * 60, durationS: 3600, ...extra });
  const TODAY = "2026-12-10";

  it("matches by day and sport, not across sports", () => {
    const result = matchWorkouts([planned("p1", "2026-12-08"), planned("p2", "2026-12-08", { sport: "cycling" })], [done("w1", "2026-12-08"), done("w2", "2026-12-08", { sport: "swimming" })], TODAY);
    expect([...result]).toEqual([["p1", "w1"]]);
  });

  it("treats close sports as one family", () => {
    expect(matchWorkouts([planned("p1", "2026-12-08", { sport: "cycling" })], [done("w1", "2026-12-08", { sport: "e_biking" })], TODAY).get("p1")).toBe("w1");
  });

  it("pairs two-a-days by time of day when the plan gives one, else by duration", () => {
    const byTime = matchWorkouts(
      [planned("am", "2026-12-08", { timeOfDay: "07:00" }), planned("pm", "2026-12-08", { timeOfDay: "18:00" })],
      [done("evening", "2026-12-08", { startMinute: 17 * 60 + 40 }), done("morning", "2026-12-08", { startMinute: 6 * 60 + 50 })],
      TODAY,
    );
    expect(Object.fromEntries(byTime)).toEqual({ am: "morning", pm: "evening" });
    const byDuration = matchWorkouts(
      [planned("long", "2026-12-08", { durationS: 7200 }), planned("short", "2026-12-08", { durationS: 1800 })],
      [done("w-short", "2026-12-08", { durationS: 1700 }), done("w-long", "2026-12-08", { durationS: 7000, startMinute: 600 })],
      TODAY,
    );
    expect(Object.fromEntries(byDuration)).toEqual({ long: "w-long", short: "w-short" });
  });

  it("matches a moved day once the planned day has passed, but never takes a workout another day's plan claims", () => {
    // Planned Saturday, done Sunday; Sunday had nothing planned.
    expect(matchWorkouts([planned("sat", "2026-12-05")], [done("sun-run", "2026-12-06")], TODAY).get("sat")).toBe("sun-run");
    // Monday's run belongs to Monday's plan; Sunday's plan stays unmatched.
    const daily = matchWorkouts([planned("sun", "2026-12-06"), planned("mon", "2026-12-07")], [done("mon-run", "2026-12-07")], TODAY);
    expect(Object.fromEntries(daily)).toEqual({ mon: "mon-run" });
    // Today's plan is not fulfilled by yesterday's run: the athlete may still do it.
    expect(matchWorkouts([planned("today", TODAY)], [done("yesterday", "2026-12-09")], TODAY).size).toBe(0);
    // A 20-minute jog does not stand in for a moved 2-hour run.
    expect(matchWorkouts([planned("long", "2026-12-05", { durationS: 7200 })], [done("jog", "2026-12-06", { durationS: 1200 })], TODAY).size).toBe(0);
  });

  it("never matches skipped workouts, keeps manual links and leaves claimed workouts alone", () => {
    expect(matchWorkouts([planned("p1", "2026-12-08", { status: "skipped" })], [done("w1", "2026-12-08")], TODAY).size).toBe(0);
    const manual = matchWorkouts([planned("p1", "2026-12-08"), planned("p2", "2026-12-08", { sport: "cycling", manualEventId: "w1" })], [done("w1", "2026-12-08")], TODAY);
    expect(Object.fromEntries(manual)).toEqual({ p2: "w1" });
    expect(matchWorkouts([planned("p1", "2026-12-08")], [done("w1", "2026-12-08")], TODAY, new Set(["w1"])).size).toBe(0);
  });
});

describe("projected training load", () => {
  it("continues the existing series exactly", () => {
    const stress = new Map([["2026-12-01", 80], ["2026-12-02", 0], ["2026-12-03", 120], ["2026-12-04", 60]]);
    const full = computeLoadSeries(stress, "2026-12-06");
    const start = full[1]!;
    const projected = projectLoadSeries({ ctl: start.ctl, atl: start.atl }, stress, "2026-12-03", "2026-12-06");
    expect(projected).toEqual(full.slice(2));
  });
});

describe("Intervals.icu workout text", () => {
  it("writes blocks, repeats, targets and cadence in Intervals.icu's syntax", () => {
    const { text, warnings } = workoutText(workout());
    expect(text).toBe(["Warm up\n- 10m 50-65%", "Main set 4x\n- Threshold 8m 95-105% 90-95rpm\n- Easy 3m 55%", "Cooldown\n- 10m Z1"].join("\n\n"));
    expect(warnings).toEqual([]);
  });

  it("writes heart rate, pace, distance and zone targets", () => {
    const { text, warnings } = workoutText(
      workout({
        sport: "running",
        blocks: [
          {
            steps: [
              { endType: "distance", endValue: 2000, targets: [{ metric: "heart_rate", unit: "zone", low: 2 }] },
              { endType: "distance", endValue: 400, targets: [{ metric: "pace", unit: "absolute", low: 4 }] },
              { endType: "time", endValue: 5430, targets: [{ metric: "heart_rate", unit: "percent_threshold", low: 85, high: 92 }] },
              { endType: "time", endValue: 300, targets: [{ metric: "pace", unit: "percent_threshold", low: 78, high: 82 }] },
              { endType: "time", endValue: 300, targets: [{ metric: "heart_rate", unit: "absolute", low: 132, high: 148.5 }] },
              { endType: "time", endValue: 300, targets: [{ metric: "power", unit: "absolute", low: 200, high: 250 }] },
            ],
          },
        ],
      }),
    );
    expect(text.split("\n")).toEqual(["- 2km Z2 HR", "- 400mtr 4:10/km Pace", "- 1h30m30s 85-92% LTHR", "- 5m 78-82% Pace", "- 5m 80-90% LTHR", "- 5m 80-100%"]);
    expect(warnings).toEqual([]);
  });

  it("warns about every step it cannot represent and says how it was sent instead", () => {
    const { text, warnings } = workoutText(
      workout({
        thresholds: {},
        description: "Stay relaxed.",
        blocks: [
          { steps: [{ name: "Warm up", endType: "lap_button", estimatedSeconds: 600 }] },
          { steps: [{ endType: "time", endValue: 600, notes: "Hold 5 min then build", targets: [{ metric: "rpe", unit: "absolute", low: 6, high: 7 }] }] },
          { steps: [{ endType: "time", endValue: 600, targets: [{ metric: "heart_rate", unit: "absolute", low: 140, high: 150 }] }] },
          { steps: [{ endType: "time", endValue: 600, targets: [{ metric: "power", unit: "absolute", low: 200, high: 220 }, { metric: "heart_rate", unit: "zone", low: 3 }] }] },
          { name: "Strength", repeat: 3, steps: [{ endType: "reps", endValue: 5, strength: { exercise: "Back squat", weightKg: 80 } }] },
        ],
      }),
    );
    expect(text).toBe(
      ["Stay relaxed.", "- Press lap Warm up 10m", "RPE 6-7. Hold 5 min then build\n- 10m", "heart rate 140-150 bpm\n- 10m", "heart rate zone 3\n- 10m 210w", "Strength: 3 sets of\nBack squat, 5 reps, 80 kg"].join("\n\n"),
    );
    expect(warnings).toHaveLength(6);
    expect(warnings[0]).toMatch(/Step 1 \(Warm up\): this step ends on the lap button; it was sent as a 10m step/);
    expect(warnings.join(" ")).toMatch(/RPE 6-7.*no RPE target/);
    expect(warnings.join(" ")).toMatch(/140-150 bpm was sent as text only, because no threshold heart rate is set/);
    expect(warnings.join(" ")).toMatch(/200-220 W was sent as its midpoint/);
    expect(warnings.join(" ")).toMatch(/second target/);
    expect(warnings.join(" ")).toMatch(/strength exercises were sent as text/);
  });

  it("builds the calendar event, with totals only for unstructured workouts", () => {
    const structured = toIntervalsEvent(workout({ timeOfDay: "06:30", environment: "indoor" })).event;
    expect(structured).toMatchObject({ category: "WORKOUT", start_date_local: "2026-12-05T06:30:00", type: "Ride", name: "Threshold 4 x 8", external_id: "11111111-1111-4111-8111-111111111111", indoor: true });
    expect(structured.moving_time).toBeUndefined();
    const plain = toIntervalsEvent(workout({ blocks: null, description: "Easy hour by feel", sport: "running", subSport: "trail", durationS: 3600, load: 45 })).event;
    expect(plain).toMatchObject({ start_date_local: "2026-12-05T00:00:00", type: "TrailRun", description: "Easy hour by feel", moving_time: 3600, icu_training_load: 45 });
  });
});

describe("FIT workout file", () => {
  it("decodes again with the official SDK to the same steps", () => {
    const { file, warnings } = encodeWorkoutFit(
      workout({
        blocks: [
          ...BLOCKS,
          {
            steps: [
              { endType: "distance", endValue: 1000, targets: [{ metric: "heart_rate", unit: "absolute", low: 120, high: 130 }] },
              { endType: "lap_button", targets: [{ metric: "pace", unit: "absolute", low: 3.5, high: 4 }] },
              { endType: "time", endValue: 60, targets: [{ metric: "heart_rate", unit: "percent_threshold", low: 80, high: 90 }] },
              { endType: "time", endValue: 60, targets: [{ metric: "power", unit: "absolute", low: 240, high: 260 }] },
            ],
          },
        ],
      }),
    );
    const stream = Stream.fromBuffer(file);
    expect(Decoder.isFIT(stream)).toBe(true);
    const decoder = new Decoder(stream);
    expect(decoder.checkIntegrity()).toBe(true);
    const { messages, errors } = decoder.read();
    expect(errors).toEqual([]);
    const m = messages as unknown as Record<string, Array<Record<string, unknown>>>;
    expect(m.fileIdMesgs![0]).toMatchObject({ type: "workout" });
    expect(m.workoutMesgs![0]).toMatchObject({ wktName: "Threshold 4 x 8", sport: "cycling", numValidSteps: 9 });
    const steps = m.workoutStepMesgs!;
    expect(steps.map((step) => step.messageIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(steps[0]).toMatchObject({ intensity: "warmup", durationType: "time", durationTime: 600, targetType: "power", customTargetPowerLow: 50, customTargetPowerHigh: 65 });
    expect(steps[1]).toMatchObject({ wktStepName: "Threshold", durationTime: 480, customTargetPowerLow: 95, customTargetPowerHigh: 105, notes: "cadence 90-95" });
    expect(steps[2]).toMatchObject({ intensity: "recovery", durationTime: 180 });
    // The repeat goes back to step 1 and runs four rounds.
    expect(steps[3]).toMatchObject({ durationType: "repeatUntilStepsCmplt", durationStep: 1, repeatSteps: 4 });
    expect(steps[4]).toMatchObject({ intensity: "cooldown", targetType: "power", targetPowerZone: 1 });
    expect(steps[5]).toMatchObject({ durationType: "distance", durationDistance: 1000, targetType: "heartRate", customTargetHeartRateLow: 220, customTargetHeartRateHigh: 230 });
    expect(steps[6]).toMatchObject({ durationType: "open", targetType: "speed", customTargetSpeedLow: 3.5, customTargetSpeedHigh: 4 });
    // 80–90 % of a 165 bpm threshold, as beats per minute plus the FIT offset of 100.
    expect(steps[7]).toMatchObject({ customTargetHeartRateLow: 232, customTargetHeartRateHigh: 249 });
    expect(steps[8]).toMatchObject({ customTargetPowerLow: 1240, customTargetPowerHigh: 1260 });
    expect(warnings).toEqual(["Step 2 (Threshold): only the first target was written, because a FIT step has one target; the others are in the notes."]);
  });

  it("refuses a workout without steps", () => {
    expect(() => encodeWorkoutFit(workout({ blocks: null }))).toThrow(/no steps/);
  });
});
