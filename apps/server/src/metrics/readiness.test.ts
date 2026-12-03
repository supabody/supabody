import { describe, expect, it } from "vitest";
import { addDays } from "../ingest/time.js";
import { readinessOn } from "./readiness.js";

const today = "2026-12-03";
/** 31 days ending today: a steady baseline with small day-to-day noise, then the last `recentDays` set to `recent`. */
function series(base: number, recent: number | null = null, recentDays = 3): Map<string, number> {
  const values = new Map<string, number>();
  for (let i = 30; i >= 0; i--) values.set(addDays(today, -i), i < recentDays && recent !== null ? recent : base + (i % 2 ? 1 : -1));
  return values;
}
const empty = new Map<string, number>();
const inputs = (overrides: Partial<Parameters<typeof readinessOn>[0]> = {}) => ({
  hrv: series(60),
  restingHr: series(50),
  sleep: series(27000, null),
  form: new Map([[today, -5]]),
  ...overrides,
});

describe("readiness", () => {
  it("is ready when recovery values are usual and fatigue is low", () => {
    const result = readinessOn(inputs(), today);
    expect(result.status).toBe("ready");
    expect(result.signals.hrv.status).toBe("within_usual_range");
    expect(result.signals.form).toBe(-5);
  });

  it("is normal with one concern", () => {
    const result = readinessOn(inputs({ restingHr: series(50, 56) }), today);
    expect(result.status).toBe("normal");
    expect(result.reasons[0]).toMatch(/Resting heart rate is above/);
  });

  it("says take it easy when HRV is low and resting heart rate high together", () => {
    const result = readinessOn(inputs({ hrv: series(60, 45), restingHr: series(50, 56) }), today);
    expect(result.status).toBe("take_it_easy");
    expect(result.reasons[0]).toMatch(/HRV is below and resting heart rate above/);
  });

  it("says take it easy when form is very low, and mentions short sleep", () => {
    const result = readinessOn(inputs({ form: new Map([[today, -35]]), sleep: series(27000, 18000, 1) }), today);
    expect(result.status).toBe("take_it_easy");
    expect(result.reasons).toEqual([expect.stringMatching(/Form is -35/), expect.stringMatching(/shorter than usual \(5\.0 h\)/)]);
  });

  it("is normal, not ready, while carrying moderate fatigue", () => {
    expect(readinessOn(inputs({ form: new Map([[today, -20]]) }), today).status).toBe("normal");
  });

  it("uses yesterday's form when today has no load row yet", () => {
    expect(readinessOn(inputs({ form: new Map([[addDays(today, -1), -40]]) }), today).signals.form).toBe(-40);
  });

  it("says so when there is nothing to compare", () => {
    const result = readinessOn({ hrv: empty, restingHr: empty, sleep: empty, form: empty }, today);
    expect(result.status).toBe("not_enough_data");
    expect(result.reasons).toHaveLength(1);
    // A few recent values without a baseline are not enough either.
    const short = new Map([[today, 40], [addDays(today, -1), 41]]);
    expect(readinessOn({ hrv: short, restingHr: empty, sleep: empty, form: empty }, today).status).toBe("not_enough_data");
  });

  it("takes what the user said into account", () => {
    const feelings = (code: string, value: number, date = today) => ({ [code]: new Map([[date, value]]) });
    expect(readinessOn(inputs({ feelings: feelings("illness_or_injury", 2) }), today)).toMatchObject({ status: "take_it_easy", reasons: [expect.stringMatching(/ill or injured/)] });
    // Yesterday's illness still counts today, unless today's answer says it is gone.
    expect(readinessOn(inputs({ feelings: feelings("illness_or_injury", 2, addDays(today, -1)) }), today).status).toBe("take_it_easy");
    expect(readinessOn(inputs({ feelings: { illness_or_injury: new Map([[addDays(today, -1), 2], [today, 0]]) } }), today).status).toBe("ready");
    expect(readinessOn(inputs({ feelings: feelings("soreness", 4) }), today)).toMatchObject({ status: "normal", reasons: ["You reported being very sore."] });
    expect(readinessOn(inputs({ feelings: { ...feelings("perceived_stress", 5), ...feelings("mood", 2) } }), today).status).toBe("take_it_easy");
    expect(readinessOn(inputs({ workoutFeel: new Map([[addDays(today, -1), 1]]) }), today).reasons).toEqual(["Yesterday's workout felt poor."]);
    // Answers alone are enough for a reading when no device data exists.
    const answersOnly = readinessOn({ hrv: empty, restingHr: empty, sleep: empty, form: empty, feelings: feelings("mood", 4) }, today);
    expect(answersOnly).toMatchObject({ status: "ready", reasons: ["Nothing you reported today points to poor recovery."] });
  });
});

