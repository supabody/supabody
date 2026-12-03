import { describe, expect, it } from "vitest";
import { addDays, parseUserTime } from "../ingest/time.js";
import { type DayWeight, TREND_SMOOTHING, bucketTrend, dayMeans, smoothWeights, weekStart, weeklyRate, weightTrend } from "./weight-trend.js";

/** `count` consecutive days from `start`, each weighing what `kg(i)` says. */
const run = (start: string, count: number, kg: (index: number) => number): DayWeight[] => Array.from({ length: count }, (_, index) => ({ date: addDays(start, index), kg: kg(index) }));

describe("dayMeans", () => {
  it("averages several readings on a day and sorts the days", () => {
    expect(dayMeans([{ date: "2026-03-10", kg: 80 }, { date: "2026-03-09", kg: 79 }, { date: "2026-03-10", kg: 81 }])).toEqual([
      { date: "2026-03-09", kg: 79 },
      { date: "2026-03-10", kg: 80.5 },
    ]);
    expect(dayMeans([])).toEqual([]);
  });
});

describe("smoothWeights", () => {
  it("starts at the first reading and has a value only on days with a reading", () => {
    expect(smoothWeights([])).toEqual([]);
    expect(smoothWeights([{ date: "2026-01-01", kg: 80 }])).toEqual([{ date: "2026-01-01", kg: 80, trendKg: 80 }]);
    expect(smoothWeights([{ date: "2026-01-01", kg: 80 }, { date: "2026-01-10", kg: 79 }]).map((point) => point.date)).toEqual(["2026-01-01", "2026-01-10"]);
  });

  it("leaves a constant weight alone", () => {
    for (const point of smoothWeights(run("2026-01-01", 40, () => 75))) expect(point.trendKg).toBeCloseTo(75, 9);
  });

  it("moves a tenth of the way towards each new daily reading", () => {
    const points = smoothWeights(run("2026-01-01", 80, (index) => (index === 0 ? 80 : 78)));
    expect(points[1]!.trendKg).toBeCloseTo(80 - TREND_SMOOTHING * 2, 9);
    for (let index = 1; index < points.length; index++) {
      expect(points[index]!.trendKg).toBeLessThan(points[index - 1]!.trendKg);
      expect(points[index]!.trendKg).toBeGreaterThan(78);
    }
    expect(points.at(-1)!.trendKg - 78).toBeLessThan(0.001);
  });

  it("treats a gap of five days as five daily steps at the new value", () => {
    const gapped = smoothWeights([{ date: "2026-01-01", kg: 80 }, { date: "2026-01-06", kg: 78 }]);
    const daily = smoothWeights([{ date: "2026-01-01", kg: 80 }, ...run("2026-01-02", 5, () => 78)]);
    expect(gapped[1]!.trendKg).toBeCloseTo(daily[5]!.trendKg, 9);
  });
});

describe("weeklyRate", () => {
  const END = "2026-06-30";

  it("follows a steady loss or gain", () => {
    // 100 g a day for 60 days: the trend lags behind but falls at the same pace.
    const losing = smoothWeights(run(addDays(END, -59), 60, (index) => 86 - index * 0.1));
    expect(weeklyRate(losing, END)!).toBeCloseTo(-0.7, 1);
    const gaining = smoothWeights(run(addDays(END, -59), 60, (index) => 70 + index * 0.05));
    expect(weeklyRate(gaining, END)!).toBeCloseTo(0.35, 1);
    expect(weeklyRate(smoothWeights(run(addDays(END, -29), 30, () => 80)), END)).toBe(0);
  });

  it("is null with fewer than four days with a reading in the last three weeks", () => {
    const old = run(addDays(END, -60), 20, () => 80);
    const three = [...old, { date: addDays(END, -14), kg: 79 }, { date: addDays(END, -7), kg: 78.5 }, { date: END, kg: 78 }];
    expect(weeklyRate(smoothWeights(three), END)).toBeNull();
    const four = [...old, { date: addDays(END, -14), kg: 79 }, { date: addDays(END, -10), kg: 78.8 }, { date: addDays(END, -7), kg: 78.5 }, { date: END, kg: 78 }];
    expect(weeklyRate(smoothWeights(four), END)).toBeLessThan(0);
  });

  it("is null when the readings lie less than ten days apart", () => {
    expect(weeklyRate(smoothWeights(run(addDays(END, -8), 9, (index) => 80 - index * 0.1)), END)).toBeNull();
    expect(weeklyRate(smoothWeights(run(addDays(END, -10), 11, (index) => 80 - index * 0.1)), END)).not.toBeNull();
  });

  it("ignores readings after the end date and an empty history", () => {
    expect(weeklyRate([], END)).toBeNull();
    const points = smoothWeights([...run(addDays(END, -29), 30, () => 80), { date: addDays(END, 3), kg: 90 }]);
    expect(weeklyRate(points, END)).toBe(0);
  });
});

describe("weightTrend", () => {
  const days: DayWeight[] = [{ date: "2026-06-01", kg: 80 }, { date: "2026-06-08", kg: 79 }, { date: "2026-06-15", kg: 78.5 }];

  it("reports latest, change, lowest, highest and the distance to a target", () => {
    const trend = weightTrend(days, { from: "2026-06-01", to: "2026-06-15", targetKg: 75 });
    expect(trend).toMatchObject({
      daysWithReadings: 3,
      latest: { date: "2026-06-15", kg: 78.5 },
      change: { from: { date: "2026-06-01", kg: 80 } },
      min: { date: "2026-06-15", kg: 78.5 },
      max: { date: "2026-06-01", kg: 80 },
      weeklyRateKg: null,
      sinceFirst: null,
      target: { targetKg: 75, direction: "lose" },
    });
    expect(trend.change!.kg).toBeCloseTo(-1.5, 9);
    expect(trend.target!.remainingKg).toBeCloseTo(3.5, 9);
    // 1.5 kg of the 5 kg from the first reading to the target.
    expect(trend.target!.progressPercent).toBeCloseTo(30, 9);
    // 80, then 79 after seven days, then 78.5 after seven more.
    const afterOneWeek = 79 + 0.9 ** 7 * (80 - 79);
    expect(trend.trendKg).toBeCloseTo(78.5 + 0.9 ** 7 * (afterOneWeek - 78.5), 9);
  });

  it("says which way the target lies, and when it is reached", () => {
    expect(weightTrend(days, { from: null, to: "2026-06-15", targetKg: 82 }).target).toMatchObject({ direction: "gain", progressPercent: 0 });
    expect(weightTrend(days, { from: null, to: "2026-06-15", targetKg: 78.52 }).target).toMatchObject({ direction: "reached", remainingKg: 0, progressPercent: 100 });
    expect(weightTrend(days, { from: null, to: "2026-06-15", targetKg: null }).target).toBeNull();
    expect(weightTrend(days, { from: null, to: "2026-06-15" }).target).toBeNull();
    // The first reading was already at the target, so there is no way to have gone.
    expect(weightTrend(days, { from: null, to: "2026-06-15", targetKg: 80 }).target).toMatchObject({ direction: "gain", progressPercent: null });
  });

  it("runs the trend over all history but takes the window's figures from the window", () => {
    const history = [...run("2026-01-01", 100, () => 90), ...run("2026-04-11", 30, () => 85)];
    const trend = weightTrend(history, { from: "2026-04-11", to: "2026-05-10" });
    expect(trend.daysWithReadings).toBe(30);
    expect(trend.max).toEqual({ date: "2026-04-11", kg: 85 });
    expect(trend.change!.kg).toBe(0);
    // The trend still remembers the 90 kg before the window.
    expect(trend.trendKg!).toBeGreaterThan(85);
    expect(trend.sinceFirst!.first).toEqual({ date: "2026-01-01", kg: 90 });
    expect(trend.sinceFirst!.trendChangeKg).toBeCloseTo(trend.trendKg! - 90, 9);
    expect(trend.weeklyRateKg!).toBeLessThan(0);
  });

  it("covers all history when no start is given and leaves out later days", () => {
    const trend = weightTrend([...days, { date: "2026-07-01", kg: 70 }], { from: null, to: "2026-06-15" });
    expect(trend.from).toBe("2026-06-01");
    expect(trend.latest).toEqual({ date: "2026-06-15", kg: 78.5 });
  });

  it("is empty, not zero, without readings in the window", () => {
    const empty = weightTrend([{ date: "2026-05-01", kg: 80 }], { from: "2026-06-01", to: "2026-06-30", targetKg: 75 });
    expect(empty).toMatchObject({ daysWithReadings: 0, latest: null, trendKg: null, weeklyRateKg: null, change: null, min: null, max: null, target: null, points: [] });
    expect(weightTrend([], { from: null, to: "2026-06-30" })).toMatchObject({ from: "2026-06-30", latest: null });
    // One reading has no change to report.
    expect(weightTrend([{ date: "2026-06-10", kg: 80 }], { from: "2026-06-01", to: "2026-06-30" }).change).toBeNull();
  });
});

describe("bucketTrend", () => {
  it("starts weeks on Monday, also across a year boundary", () => {
    expect(weekStart("2026-10-05")).toBe("2026-10-05");
    expect(weekStart("2026-10-04")).toBe("2026-09-28");
    expect(weekStart("2027-01-01")).toBe("2026-12-28");
  });

  it("gives each week or month its mean and the trend at its last reading, leaving empty ones out", () => {
    const points = smoothWeights([{ date: "2026-09-28", kg: 80 }, { date: "2026-09-30", kg: 79 }, { date: "2026-10-04", kg: 78 }, { date: "2026-10-20", kg: 77 }]);
    const weeks = bucketTrend(points, "week");
    expect(weeks.map((week) => week.start)).toEqual(["2026-09-28", "2026-10-19"]);
    expect(weeks[0]).toMatchObject({ kg: 79, trendKg: points[2]!.trendKg, daysWithReadings: 3 });
    const months = bucketTrend(points, "month");
    expect(months.map((month) => month.start)).toEqual(["2026-09-01", "2026-10-01"]);
    expect(months[1]).toMatchObject({ kg: 77.5, trendKg: points[3]!.trendKg });
  });
});

describe("parseUserTime", () => {
  it("refuses dates that do not exist instead of rolling them over", () => {
    expect(parseUserTime("2026-02-30", "Europe/Helsinki")).toBeNull();
    expect(parseUserTime("2026-02-30T08:00", "Europe/Helsinki")).toBeNull();
    expect(parseUserTime("2026-13-01", "UTC")).toBeNull();
    expect(parseUserTime("2026-02-30T08:00:00+02:00", "UTC")).toBeNull();
    expect(parseUserTime("2028-02-29", "UTC")!.instant.toISOString()).toBe("2028-02-29T12:00:00.000Z");
  });

  it("reads local time in the given zone on both sides of a clock change", () => {
    // Helsinki moves from UTC+2 to UTC+3 on 2026-03-29.
    expect(parseUserTime("2026-03-28T23:30", "Europe/Helsinki")).toEqual({ instant: new Date("2026-03-28T21:30:00Z"), utcOffsetSeconds: 7200 });
    expect(parseUserTime("2026-03-29T23:30", "Europe/Helsinki")).toEqual({ instant: new Date("2026-03-29T20:30:00Z"), utcOffsetSeconds: 10800 });
  });
});
