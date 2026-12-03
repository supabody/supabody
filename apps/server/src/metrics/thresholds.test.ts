import { describe, expect, it } from "vitest";
import { heartRateCurve } from "./curves.js";
import { suggestThresholds } from "./thresholds.js";

const none = { ftpW: null, thresholdHrBpm: null, maxHrBpm: null, thresholdPaceMps: null };
const at = (value: number, activityId = "w1", date = "2026-11-20") => ({ value, activityId, date });

describe("threshold suggestions", () => {
  it("suggests a higher maximum heart rate only beyond noise", () => {
    expect(suggestThresholds({ ...none, maxHrBpm: 185 }, { hr60s: at(186.4) })).toEqual([]);
    const [suggestion] = suggestThresholds({ ...none, maxHrBpm: 185 }, { hr60s: at(191.2) });
    expect(suggestion).toMatchObject({ field: "maxHrBpm", current: 185, suggested: 191, basedOn: { activityId: "w1", date: "2026-11-20" } });
    expect(suggestThresholds(none, { hr60s: at(178) })[0]).toMatchObject({ field: "maxHrBpm", current: null, suggested: 178, reason: expect.stringMatching(/likely a little higher/) });
  });

  it("derives threshold heart rate from a 20-minute effort, never above the maximum and never lower", () => {
    expect(suggestThresholds({ ...none, thresholdHrBpm: 165, maxHrBpm: 190 }, { hr20m: at(180) })).toEqual([
      expect.objectContaining({ field: "thresholdHrBpm", current: 165, suggested: 171 }),
    ]);
    expect(suggestThresholds({ ...none, thresholdHrBpm: 170, maxHrBpm: 190 }, { hr20m: at(180) })).toEqual([]);
    expect(suggestThresholds({ ...none, thresholdHrBpm: 175, maxHrBpm: 190 }, { hr20m: at(160) })).toEqual([]);
    expect(suggestThresholds({ ...none, maxHrBpm: 160 }, { hr20m: at(175) })).toEqual([]);
  });

  it("suggests FTP from 20-minute power and threshold pace from race-length runs", () => {
    expect(suggestThresholds({ ...none, ftpW: 220 }, { power20m: at(250) })[0]).toMatchObject({ field: "ftpW", suggested: 238 });
    expect(suggestThresholds({ ...none, ftpW: 236 }, { power20m: at(250) })).toEqual([]);
    // 10 km in 50:00 is 3.333 m/s; 97 % of that is 3.233 m/s, about 5:09 /km. The 5 km gives less here.
    const [pace] = suggestThresholds(none, { run10kS: at(3000, "ten"), run5kS: at(1500, "five") });
    expect(pace).toMatchObject({ field: "thresholdPaceMps", suggested: 3.233, basedOn: { activityId: "ten" }, reason: expect.stringMatching(/5:09 \/km/) });
    expect(suggestThresholds({ ...none, thresholdPaceMps: 3.2 }, { run10kS: at(3000) })).toEqual([]);
  });
});

describe("heart-rate curve", () => {
  it("averages heart rate over one and twenty minutes, ignoring impossible readings", () => {
    const elapsed = Float64Array.from({ length: 1500 }, (_, i) => i);
    const heartRate = Float64Array.from({ length: 1500 }, (_, i) => (i === 100 ? 255 : i < 1200 ? 160 : 180));
    const curve = heartRateCurve(elapsed, heartRate);
    expect(curve["60"]).toBe(180);
    expect(curve["1200"]).toBeGreaterThan(160);
    expect(curve["1200"]).toBeLessThan(166);
    expect(heartRateCurve(elapsed, undefined)).toEqual({});
  });
});
