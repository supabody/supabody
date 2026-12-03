import { describe, expect, it } from "vitest";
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
    expect(workoutShape({ ...ride(2700, () => 140), signal: "heart_rate", threshold: 170 })!.summary).toBe("steady 45 min moderate");
    expect(workoutShape({ ...ride(2700, () => 110), signal: "heart_rate", threshold: 170 })!.summary).toBe("steady 45 min easy");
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
});
