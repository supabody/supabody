import { describe, expect, it } from "vitest";
import { NO_HISTORY_TEXT, planBackfill } from "./backfill.js";
import { mapPersonalCycle, mapPushCycles, personalCycleStart } from "./cycles.js";

const now = new Date("2026-12-02T10:00:00Z");
const ALL = ["ACTIVITY_EXPORT", "HEALTH_EXPORT", "HISTORICAL_DATA_EXPORT"];
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

describe("planBackfill", () => {
  it("covers the depth in ranges of 30 days at most, newest first", () => {
    const plan = planBackfill({ depthDays: 75, permissions: ALL, previous: null, lastDataAt: null, now })!;
    expect(plan.skipped).toBeUndefined();
    expect(plan.state).toEqual({
      from: "2026-09-19",
      to: "2026-12-02",
      pending: [
        { from: "2026-11-18", to: "2026-12-02", done: [] },
        { from: "2026-10-19", to: "2026-11-17", done: [] },
        { from: "2026-09-19", to: "2026-10-18", done: [] },
      ],
      blocked: [],
    });
    for (const range of plan.state.pending) expect(days(range.from, range.to)).toBeLessThanOrEqual(30);
  });

  it("plans nothing when switched off, and says why when the user did not share history", () => {
    expect(planBackfill({ depthDays: 0, permissions: ALL, previous: null, lastDataAt: null, now })).toBeNull();
    const plan = planBackfill({ depthDays: 90, permissions: ["HEALTH_EXPORT"], previous: null, lastDataAt: null, now })!;
    expect(plan).toEqual({ state: { from: null, to: null, pending: [], blocked: [] }, skipped: NO_HISTORY_TEXT });
  });

  it("asks only for the gap on a reconnect, from the day before data last arrived", () => {
    const previous = { from: "2026-07-01", to: "2026-09-28", pending: [], blocked: ["hrv"] };
    const plan = planBackfill({ depthDays: 90, permissions: ALL, previous, lastDataAt: new Date("2026-11-20T08:00:00Z"), now })!;
    // The refusals of last time are forgotten: Garmin may answer differently now.
    expect(plan.state).toEqual({ from: "2026-07-01", to: "2026-12-02", pending: [{ from: "2026-11-19", to: "2026-12-02", done: [] }], blocked: [] });
  });

  it("never reaches back further than the depth, however long the gap", () => {
    const previous = { from: "2025-01-01", to: "2025-03-31", pending: [], blocked: [] };
    const plan = planBackfill({ depthDays: 30, permissions: ALL, previous, lastDataAt: new Date("2025-04-02T00:00:00Z"), now })!;
    expect(plan.state.pending).toEqual([{ from: "2026-11-03", to: "2026-12-02", done: [] }]);
  });

  it("keeps older ranges an interrupted plan had not sent yet", () => {
    const previous = { from: "2026-09-04", to: "2026-11-25", pending: [{ from: "2026-09-04", to: "2026-10-03", done: ["dailies"], attempts: 2 }], blocked: [] };
    const plan = planBackfill({ depthDays: 90, permissions: ALL, previous, lastDataAt: new Date("2026-11-30T00:00:00Z"), now })!;
    expect(plan.state.pending).toEqual([
      { from: "2026-11-29", to: "2026-12-02", done: [] },
      { from: "2026-09-04", to: "2026-10-03", done: ["dailies"] },
    ]);
  });

  it("plans the whole depth when history was not shared at the earlier connection", () => {
    const previous = { from: null, to: null, pending: [], blocked: [] };
    const plan = planBackfill({ depthDays: 30, permissions: ALL, previous, lastDataAt: new Date("2026-12-01T00:00:00Z"), now })!;
    expect(plan.state.pending).toEqual([{ from: "2026-11-03", to: "2026-12-02", done: [] }]);
  });
});

describe("Garmin cycle mappers", () => {
  it("maps a pushed cycle and leaves out forecasts, pregnancy records and broken items", () => {
    expect(
      mapPushCycles([
        { userId: "u", summaryId: "x1", periodStartDate: "2026-11-01", dayInCycle: 12, periodLength: 5, currentPhase: 2, currentPhaseType: "FOLLICULAR", lengthOfCurrentPhase: 9, daysUntilNextPhase: 3, predictedCycleLength: 28, isPredictedCycle: false, cycleLength: 28, lastUpdatedTimeInSeconds: 1_790_000_000 },
        { userId: "u", periodStartDate: "2026-11-29", isPredictedCycle: true, predictedCycleLength: 28 },
        { userId: "u", periodStartDate: "2026-05-01", currentPhaseType: "FIRST_TRIMESTER" },
        { userId: "u", periodStartDate: "2026-05-01", pregnancySnapshot: { numOfBabies: "SINGLE" } },
        { userId: "u", periodStartDate: "01/11/2026", periodLength: 5 },
        { userId: "u" },
      ]),
    ).toEqual([{ startDate: "2026-11-01", periodLengthDays: 5, cycleLengthDays: 28, predictedCycleLengthDays: 28 }]);
  });

  it("treats zero, fractions and absurd lengths as not reported", () => {
    expect(mapPushCycles([{ periodStartDate: "2026-11-01", periodLength: 0, cycleLength: 28.5, predictedCycleLength: 4000 }])).toEqual([
      { startDate: "2026-11-01", periodLengthDays: null, cycleLengthDays: null, predictedCycleLengthDays: null },
    ]);
  });

  it("maps the Personal API's cycle summary", () => {
    const summary = { startDate: { date: "2026-11-01T00:00:00.0", localDate: "2026-11-01" }, endDate: { localDate: "2026-11-28" }, dayInCycle: 12, periodLength: 5, currentPhase: 2, predictedCycleLength: 28, predictedCycle: false, pregnancyCycle: false, fertileWindowStart: 10, lengthOfFertileWindow: 7 };
    expect(mapPersonalCycle(summary)).toEqual({ startDate: "2026-11-01", periodLengthDays: 5, predictedCycleLengthDays: 28 });
    expect(personalCycleStart(summary)).toBe("2026-11-01");
    expect(mapPersonalCycle({ ...summary, predictedCycle: true })).toBeNull();
    // A pregnancy record is not stored, but its start still tells where the cycle before it ended.
    expect(mapPersonalCycle({ ...summary, pregnancyCycle: true, dueDate: { localDate: "2027-08-01" } })).toBeNull();
    expect(personalCycleStart({ ...summary, pregnancyCycle: true })).toBe("2026-11-01");
    expect(mapPersonalCycle(null)).toBeNull();
    expect(mapPersonalCycle({ periodLength: 5 })).toBeNull();
  });
});
