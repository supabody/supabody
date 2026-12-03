import type { Sport, SubSport } from "@supabody/shared";
import { XMLParser } from "fast-xml-parser";
import type { CanonicalLap, CanonicalWorkout } from "../canonical.js";
import type { Streams } from "../streams.js";
import { UnsupportedFileError } from "./fit.js";

type Node = Record<string, unknown>;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  isArray: (name) => ["trk", "trkseg", "trkpt", "Activity", "Lap", "Track", "Trackpoint"].includes(name),
});

const node = (value: unknown): Node => (value && typeof value === "object" ? (value as Node) : {});
const list = (value: unknown): Node[] => (Array.isArray(value) ? (value as Node[]) : value === undefined ? [] : [node(value)]);
const text = (value: unknown): string | null => {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number") return String(value);
  const inner = node(value)["#text"];
  return typeof inner === "string" ? inner.trim() || null : null;
};
const num = (value: unknown): number | null => {
  const raw = text(value);
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
};
const time = (value: unknown): Date | null => {
  const raw = text(value);
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.sqrt(a));
}

interface Point {
  at: Date;
  lat: number | null;
  lng: number | null;
  altitude: number | null;
  distance: number | null;
  heartRate: number | null;
  cadence: number | null;
  power: number | null;
  speed: number | null;
  temperature: number | null;
}

/** Builds streams from track points, deriving distance and speed from positions where absent. */
function toStreams(points: Point[], startAt: Date): Streams {
  const n = points.length;
  const col = (pick: (p: Point) => number | null) => Float64Array.from(points, (p) => pick(p) ?? NaN);
  const elapsed = Float64Array.from(points, (p) => (p.at.getTime() - startAt.getTime()) / 1000);
  const distance = col((p) => p.distance);
  if (distance.every(Number.isNaN)) {
    let total = 0;
    let previous: Point | null = null;
    for (let i = 0; i < n; i++) {
      const p = points[i]!;
      if (p.lat !== null && p.lng !== null) {
        if (previous) total += haversineM(previous.lat!, previous.lng!, p.lat, p.lng);
        previous = p;
        distance[i] = total;
      }
    }
  }
  const speed = col((p) => p.speed);
  if (speed.every(Number.isNaN)) {
    for (let i = 1; i < n; i++) {
      const dt = elapsed[i]! - elapsed[i - 1]!;
      const dd = distance[i]! - distance[i - 1]!;
      if (dt > 0 && dt <= 10 && !Number.isNaN(dd)) speed[i] = dd / dt;
    }
  }
  return {
    elapsed_s: elapsed,
    heart_rate: col((p) => p.heartRate),
    power: col((p) => p.power),
    speed,
    cadence: col((p) => p.cadence),
    altitude: col((p) => p.altitude),
    distance,
    lat: col((p) => p.lat),
    lng: col((p) => p.lng),
    temperature: col((p) => p.temperature),
  };
}

function sportFromText(raw: string | null): { sport: Sport; subSport: SubSport } {
  const t = (raw ?? "").toLowerCase();
  const pick = (sport: Sport, subSport: SubSport = "generic") => ({ sport, subSport });
  if (/trail.?run/.test(t)) return pick("running", "trail");
  if (/treadmill/.test(t)) return pick("running", "treadmill");
  if (/run|^9$/.test(t)) return pick("running");
  if (/mountain.?bik|mtb/.test(t)) return pick("cycling", "mountain");
  if (/gravel/.test(t)) return pick("cycling", "gravel_cycling");
  if (/virtual.?ride|indoor.?cycl|spin/.test(t)) return pick("cycling", "indoor_cycling");
  if (/e-?bik/.test(t)) return pick("e_biking");
  if (/bik|cycl|ride|^1$/.test(t)) return pick("cycling");
  if (/open.?water/.test(t)) return pick("swimming", "open_water");
  if (/swim/.test(t)) return pick("swimming");
  if (/hik/.test(t)) return pick("hiking");
  if (/walk/.test(t)) return pick("walking");
  if (/row/.test(t)) return pick("rowing");
  if (/nordic|cross.?country.?ski|xc.?ski/.test(t)) return pick("cross_country_skiing");
  if (/ski/.test(t)) return pick("alpine_skiing");
  if (/strength|weight/.test(t)) return pick("training", "strength_training");
  if (/yoga/.test(t)) return pick("training", "yoga");
  return pick("generic");
}

export function parseGpx(file: Buffer): CanonicalWorkout[] {
  const gpx = node(node(parser.parse(file)).gpx);
  const tracks = list(gpx.trk);
  const workouts = tracks.flatMap((trk): CanonicalWorkout[] => {
    const points: Point[] = list(trk.trkseg).flatMap((segment) =>
      list(segment.trkpt).flatMap((pt) => {
        const at = time(pt.time);
        if (!at) return [];
        const extensions = node(pt.extensions);
        const tpx = node(extensions.TrackPointExtension);
        return [
          {
            at,
            lat: num(pt["@lat"]),
            lng: num(pt["@lon"]),
            altitude: num(pt.ele),
            distance: null,
            heartRate: num(tpx.hr) ?? num(extensions.hr) ?? num(extensions.heartrate),
            cadence: num(tpx.cad) ?? num(extensions.cad) ?? num(extensions.cadence),
            power: num(extensions.power) ?? num(tpx.power) ?? num(extensions.PowerInWatts),
            speed: num(tpx.speed),
            temperature: num(tpx.atemp) ?? num(extensions.atemp),
          },
        ];
      }),
    );
    points.sort((a, b) => a.at.getTime() - b.at.getTime());
    const first = points[0];
    const last = points.at(-1);
    if (!first || !last) return [];
    return [
      {
        externalId: null,
        name: text(trk.name),
        startAt: first.at,
        endAt: last.at,
        entryMethod: "file",
        device: { appId: text(gpx["@creator"]) },
        ...sportFromText(text(trk.type)),
        summary: {},
        streams: toStreams(points, first.at),
      },
    ];
  });
  if (workouts.length === 0) throw new UnsupportedFileError("GPX file has no track with timestamps (routes and waypoints are not activities)");
  return workouts;
}

export function parseTcx(file: Buffer): CanonicalWorkout[] {
  const root = node(node(parser.parse(file)).TrainingCenterDatabase);
  const activities = list(node(root.Activities).Activity);
  const workouts = activities.flatMap((activity): CanonicalWorkout[] => {
    const laps: CanonicalLap[] = [];
    const points: Point[] = [];
    let energy = 0;
    let anyEnergy = false;
    for (const lap of list(activity.Lap)) {
      const lapStart = time(lap["@StartTime"]);
      const calories = num(lap.Calories);
      if (calories !== null) {
        energy += calories;
        anyEnergy = true;
      }
      const elapsed = num(lap.TotalTimeSeconds);
      const distance = num(lap.DistanceMeters);
      if (lapStart) {
        laps.push({
          startAt: lapStart,
          elapsedTimeS: elapsed,
          distanceM: distance,
          avgHrBpm: num(node(lap.AverageHeartRateBpm).Value),
          maxHrBpm: num(node(lap.MaximumHeartRateBpm).Value),
          avgCadenceRpm: num(lap.Cadence),
          avgSpeedMps: elapsed && distance !== null ? distance / elapsed : null,
          triggerMethod: text(lap.TriggerMethod)?.toLowerCase() ?? null,
        });
      }
      for (const track of list(lap.Track)) {
        for (const tp of list(track.Trackpoint)) {
          const at = time(tp.Time);
          if (!at) continue;
          const position = node(tp.Position);
          const tpx = node(node(tp.Extensions).TPX);
          points.push({
            at,
            lat: num(position.LatitudeDegrees),
            lng: num(position.LongitudeDegrees),
            altitude: num(tp.AltitudeMeters),
            distance: num(tp.DistanceMeters),
            heartRate: num(node(tp.HeartRateBpm).Value),
            cadence: num(tp.Cadence) ?? num(tpx.RunCadence),
            power: num(tpx.Watts),
            speed: num(tpx.Speed),
            temperature: null,
          });
        }
      }
    }
    points.sort((a, b) => a.at.getTime() - b.at.getTime());
    const startAt = laps[0]?.startAt ?? points[0]?.at ?? time(activity.Id);
    if (!startAt) return [];
    const lastLap = laps.at(-1);
    const lapEnd = lastLap ? new Date(lastLap.startAt.getTime() + (lastLap.elapsedTimeS ?? 0) * 1000) : startAt;
    const lastPoint = points.at(-1)?.at ?? startAt;
    const endAt = lapEnd > lastPoint ? lapEnd : lastPoint;
    const totalLapDistance = laps.reduce((sum, lap) => sum + (lap.distanceM ?? 0), 0);
    const creator = node(activity.Creator);
    return [
      {
        externalId: null,
        startAt,
        endAt,
        entryMethod: "file",
        device: { model: text(creator.Name), serial: text(creator.UnitId) },
        ...sportFromText(text(activity["@Sport"]) === "Biking" ? "cycling" : text(activity["@Sport"])),
        summary: { energyKcal: anyEnergy ? energy : null, distanceM: points.length === 0 && totalLapDistance > 0 ? totalLapDistance : null },
        laps,
        streams: points.length ? toStreams(points, startAt) : {},
      },
    ];
  });
  if (workouts.length === 0) throw new UnsupportedFileError("TCX file contains no activities");
  return workouts;
}
