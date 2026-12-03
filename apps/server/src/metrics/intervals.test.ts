import { describe, expect, it } from "vitest";
import { deriveWorkoutMetrics } from "../ingest/writer.js";
import { duration, workoutShape } from "./intervals.js";

/** One sample per second for `seconds`, value from `at(second)`. */
function ride(seconds: number, at: (s: number) => number) {
  return { elapsed: Float64Array.from({ length: seconds }, (_, i) => i), values: Float64Array.from({ length: seconds }, (_, i) => at(i)) };
}
/** 10 min warm-up, then `reps` × (`on` s hard, `off` s easy), then 10 min cool-down. */
function repeats(reps: number, on: number, off: number, hard: number, easy: number) {
  const warm = 600;
  const length = warm * 2 + reps * (on + off);
  return ride(length, (s) => {
    if (s < warm || s >= length - warm) return easy;
    return (s - warm) % (on + off) < on ? hard : easy;
  });
}

describe("workout shape", () => {
  it("reads repeated intervals with their recoveries", () => {
    const shape = workoutShape({ ...repeats(6, 300, 120, 280, 150), signal: "power", threshold: 250 })!;
    expect(shape.intervals).toHaveLength(6);
    expect(shape.summary).toBe("6×5 min very hard, 2 min easy (62 min total)");
  });

  it("reads a steady session against the threshold", () => {
    // Heart rate has its own scale: 86 % of threshold heart rate is an easy run (zone 2), 93 % a tempo effort.
    expect(workoutShape({ ...ride(2700, () => 146), signal: "heart_rate", threshold: 170 })!.summary).toBe("steady 45 min easy");
    expect(workoutShape({ ...ride(2700, () => 158), signal: "heart_rate", threshold: 170 })!.summary).toBe("steady 45 min moderate");
    expect(workoutShape({ ...ride(2700, () => 110), signal: "heart_rate", threshold: 170 })!.summary).toBe("steady 45 min easy");
    // So does running speed: 80 % of threshold speed is easy, where 80 % of FTP on a bike would be moderate.
    expect(workoutShape({ ...ride(2700, () => 3.2), signal: "pace", threshold: 4 })!.summary).toBe("steady 45 min easy");
    expect(workoutShape({ ...ride(2700, () => 200), signal: "power", threshold: 250 })!.summary).toBe("steady 45 min moderate");
    // Without a threshold it can only say that the pace never changed much.
    expect(workoutShape({ ...ride(2700, (s) => 3 + (s % 2) * 0.05), signal: "pace", threshold: null })!.summary).toBe("steady 45 min");
  });

  it("finds efforts against the workout's own typical value when no threshold is known", () => {
    const shape = workoutShape({ ...repeats(4, 240, 120, 4.2, 3.0), signal: "pace", threshold: null })!;
    expect(shape.summary).toBe("4×4 min hard, 2 min easy (44 min total)");
    expect(shape.intervals[0]!.avg).toBeCloseTo(4.2, 1);
  });

  it("describes uneven efforts as a range, and a single long effort as steady", () => {
    const pyramid = ride(3600, (s) => ((s >= 600 && s < 720) || (s >= 1200 && s < 1500) || (s >= 2000 && s < 2600) ? 300 : 150));
    expect(workoutShape({ ...pyramid, signal: "power", threshold: 250 })!.summary).toBe("3 very hard efforts of 2 min–10 min, 17 min in all (60 min total)");
    const tempo = ride(2400, (s) => (s < 300 ? 150 : 235));
    expect(workoutShape({ ...tempo, signal: "power", threshold: 250 })!.summary).toBe("steady 40 min hard");
  });

  it("bridges a short dip and ignores a short spike", () => {
    // 8 minutes hard with a 10-second dip in the middle, and a 20-second sprint later.
    const bumpy = ride(2400, (s) => ((s >= 600 && s < 1080 && !(s >= 840 && s < 850)) ? 300 : s >= 1800 && s < 1820 ? 600 : 150));
    const shape = workoutShape({ ...bumpy, signal: "power", threshold: 250 })!;
    expect(shape.intervals).toHaveLength(1);
    expect(shape.summary).toBe("8 min very hard within 40 min");
  });

  it("needs five minutes of data", () => {
    expect(workoutShape({ ...ride(200, () => 200), signal: "power", threshold: 250 })).toBeNull();
    expect(duration(45)).toBe("45 s");
    expect(duration(150)).toBe("2.5 min");
    expect(duration(1500)).toBe("25 min");
  });

  it("reads a run from heart rate when only the heart-rate threshold is known", () => {
    // A 5 km race: 10 min easy, 21.5 min hard, 10 min easy. Most of the time is hard, so pace against the run's own
    // typical value finds nothing; heart rate against threshold heart rate does.
    const seconds = 2490;
    const phase = (s: number) => (s >= 600 && s < 1890 ? "hard" : "easy");
    const { elapsed, values: speed } = ride(seconds, (s) => (phase(s) === "hard" ? 3.9 : 2.7));
    const heartRate = Float64Array.from({ length: seconds }, (_, s) => (phase(s) === "hard" ? 181 : 138));
    const derived = deriveWorkoutMetrics({ movingTimeS: seconds }, { elapsed_s: elapsed, speed, heart_rate: heartRate }, { ftpW: null, thresholdHrBpm: 165, maxHrBpm: 190, restingHrBpm: null, thresholdPaceMps: null, hrZoneBoundsBpm: null, powerZoneBoundsW: null }, "running");
    expect(derived.shape).toBe("22 min very hard within 42 min");
    expect(derived.workIntervals?.[0]?.signal).toBe("heart_rate");
    // With a threshold pace, pace is read as before.
    const withPace = deriveWorkoutMetrics({ movingTimeS: seconds }, { elapsed_s: elapsed, speed, heart_rate: heartRate }, { ftpW: null, thresholdHrBpm: 165, maxHrBpm: 190, restingHrBpm: null, thresholdPaceMps: 3.7, hrZoneBoundsBpm: null, powerZoneBoundsW: null }, "running");
    expect(withPace.workIntervals?.[0]?.signal).toBe("pace");
  });
});
