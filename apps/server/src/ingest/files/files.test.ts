import { describe, expect, it } from "vitest";
import { buildFit, buildGpx, buildTcx } from "../../../test/fixtures.js";
import { detectActivityFile, parseActivityFile, UnsupportedFileError } from "./index.js";

const start = new Date("2026-06-14T07:30:00Z");

describe("FIT", () => {
  it("reads session summary, laps, streams, device and UTC offset", () => {
    const [workout, ...rest] = parseActivityFile("fit", buildFit({ start, seconds: 1200, power: () => 200, heartRate: (t) => 120 + t / 60, lapsAt: [600] }));
    expect(rest).toHaveLength(0);
    expect(workout).toMatchObject({
      externalId: `fit:3999000111:${start.getTime() / 1000}:0`,
      sport: "cycling",
      subSport: "road",
      startAt: start,
      endAt: new Date("2026-06-14T07:50:00Z"),
      utcOffsetSeconds: 7200,
      entryMethod: "file",
      device: { serial: "3999000111", manufacturer: "garmin" },
    });
    expect(workout!.summary).toMatchObject({ elapsedTimeS: 1200, movingTimeS: 1200, distanceM: 9600, energyKcal: 650, elevationGainM: 3 });
    expect(workout!.laps).toHaveLength(2);
    expect(workout!.laps![0]).toMatchObject({ startAt: start, elapsedTimeS: 600, distanceM: 4800, triggerMethod: "manual" });
    expect(workout!.laps![1]!.triggerMethod).toBe("session_end");
    const s = workout!.streams!;
    expect(s.elapsed_s).toHaveLength(1201);
    expect(s.elapsed_s![1200]).toBe(1200);
    expect(s.power![5]).toBe(200);
    expect(s.heart_rate![600]).toBe(130);
    expect(s.lat![0]).toBeCloseTo(60.17, 5);
    expect(s.lng![0]).toBeCloseTo(24.94, 5);
    expect(s.distance![10]).toBe(80);
  });

  it("recovers a workout from a file with no session message", () => {
    const [workout] = parseActivityFile("fit", buildFit({ start, seconds: 300, truncated: true }));
    expect(workout).toMatchObject({ sport: "generic", startAt: start, endAt: new Date(start.getTime() + 300_000), utcOffsetSeconds: null });
    expect(workout!.streams!.elapsed_s).toHaveLength(301);
  });

  it("maps camel-cased FIT sport names", () => {
    const [workout] = parseActivityFile("fit", buildFit({ start, seconds: 60, sport: "eBiking", subSport: "eBikeMountain" }));
    expect(workout).toMatchObject({ sport: "e_biking", subSport: "e_bike_mountain" });
  });

  it("rejects garbage as unsupported", () => {
    expect(() => parseActivityFile("fit", Buffer.from("not a fit file at all"))).toThrow(UnsupportedFileError);
  });
});

describe("GPX", () => {
  it("derives distance and speed from positions and reads heart rate and cadence", () => {
    const [workout] = parseActivityFile("gpx", buildGpx({ start, seconds: 600, type: "trail running" }));
    expect(workout).toMatchObject({ name: "Morning Run", sport: "running", subSport: "trail", externalId: null, startAt: start });
    expect(workout!.utcOffsetSeconds).toBeUndefined();
    const s = workout!.streams!;
    expect(s.elapsed_s).toHaveLength(121);
    expect(s.distance!.at(-1)!).toBeGreaterThan(1790);
    expect(s.distance!.at(-1)!).toBeLessThan(1810);
    expect(s.speed![50]).toBeCloseTo(3, 1);
    expect(s.heart_rate![1]).toBe(145);
    expect(s.cadence![0]).toBe(88);
  });

  it("rejects a GPX without timed track points", () => {
    expect(() => parseActivityFile("gpx", Buffer.from('<gpx><rte><rtept lat="1" lon="2"/></rte></gpx>'))).toThrow(UnsupportedFileError);
  });
});

describe("TCX", () => {
  it("reads laps, power, speed and the creator device", () => {
    const [workout] = parseActivityFile("tcx", buildTcx({ start, seconds: 400 }));
    expect(workout).toMatchObject({ sport: "cycling", startAt: start, endAt: new Date(start.getTime() + 400_000), device: { model: "Edge 540", serial: "12345" } });
    expect(workout!.summary.energyKcal).toBe(400);
    expect(workout!.laps![0]).toMatchObject({ elapsedTimeS: 400, distanceM: 2800, avgHrBpm: 150, triggerMethod: "manual" });
    expect(workout!.streams!.power![3]).toBe(210);
    expect(workout!.streams!.distance!.at(-1)).toBe(2800);
  });
});

describe("detectActivityFile", () => {
  it("goes by content before file name", () => {
    expect(detectActivityFile("activity.bin", buildFit({ start, seconds: 5 }))).toBe("fit");
    expect(detectActivityFile("export.dat", buildGpx({ start, seconds: 5 }))).toBe("gpx");
    expect(detectActivityFile("x", buildTcx({ start, seconds: 4 }))).toBe("tcx");
    expect(detectActivityFile("archive.fit", Buffer.from([0x50, 0x4b, 3, 4]))).toBe("zip");
    expect(detectActivityFile("notes.txt", Buffer.from("hello"))).toBeNull();
  });
});
