import { Encoder, Profile } from "@garmin/fitsdk";

export interface FitOptions {
  start: Date;
  /** Length of the recording in seconds (one record per second). */
  seconds: number;
  sport?: string;
  subSport?: string;
  serial?: number;
  /** Local time minus UTC, in seconds. */
  utcOffsetSeconds?: number;
  power?: (t: number) => number;
  heartRate?: (t: number) => number;
  /** Constant speed in m/s. */
  speed?: number;
  /** Seconds at which a new lap starts (besides 0). */
  lapsAt?: number[];
  /** Leave out the session message, as in a file cut off by a crash. */
  truncated?: boolean;
}

const FIT_EPOCH_S = 631_065_600;
const DEG_TO_SEMICIRCLE = 2 ** 31 / 180;

/** Builds a realistic FIT activity file with the official SDK's encoder. */
export function buildFit(options: FitOptions): Buffer {
  const { start, seconds, speed = 8 } = options;
  const at = (t: number) => new Date(start.getTime() + t * 1000);
  const sdk = new Encoder();
  // The SDK types messages loosely; fields here follow the FIT profile names.
  const encoder = { onMesg: (mesgNum: number, mesg: Record<string, unknown>) => sdk.onMesg(mesgNum, mesg as never) };
  encoder.onMesg(Profile.MesgNum.FILE_ID!, {
    type: "activity",
    manufacturer: "garmin",
    product: 3843,
    serialNumber: options.serial ?? 3_999_000_111,
    timeCreated: start,
  });
  for (let t = 0; t <= seconds; t++) {
    encoder.onMesg(Profile.MesgNum.RECORD!, {
      timestamp: at(t),
      positionLat: Math.round((60.17 + t * 0.00005) * DEG_TO_SEMICIRCLE),
      positionLong: Math.round(24.94 * DEG_TO_SEMICIRCLE),
      distance: speed * t,
      enhancedSpeed: speed,
      enhancedAltitude: 20 + t * 0.05,
      ...(options.heartRate ? { heartRate: Math.round(options.heartRate(t)) } : {}),
      ...(options.power ? { power: Math.round(options.power(t)) } : {}),
      cadence: 85,
      temperature: 18,
    });
  }
  if (!options.truncated) {
    const lapStarts = [0, ...(options.lapsAt ?? [])];
    lapStarts.forEach((lapStart, index) => {
      const lapEnd = lapStarts[index + 1] ?? seconds;
      encoder.onMesg(Profile.MesgNum.LAP!, {
        timestamp: at(lapEnd),
        startTime: at(lapStart),
        totalElapsedTime: lapEnd - lapStart,
        totalTimerTime: lapEnd - lapStart,
        totalDistance: speed * (lapEnd - lapStart),
        lapTrigger: index === lapStarts.length - 1 ? "sessionEnd" : "manual",
      });
    });
    encoder.onMesg(Profile.MesgNum.SESSION!, {
      timestamp: at(seconds),
      startTime: start,
      totalElapsedTime: seconds,
      totalTimerTime: seconds,
      totalDistance: speed * seconds,
      sport: options.sport ?? "cycling",
      subSport: options.subSport ?? "road",
      totalCalories: 650,
      totalAscent: 3,
    });
    encoder.onMesg(Profile.MesgNum.ACTIVITY!, {
      timestamp: at(seconds),
      numSessions: 1,
      localTimestamp: Math.floor(at(seconds).getTime() / 1000) - FIT_EPOCH_S + (options.utcOffsetSeconds ?? 7200),
    });
  }
  return Buffer.from(sdk.close());
}

export function buildGpx(options: { start: Date; seconds: number; type?: string; name?: string }): Buffer {
  const points = [];
  for (let t = 0; t <= options.seconds; t += 5) {
    const time = new Date(options.start.getTime() + t * 1000).toISOString();
    // ~3 m/s northwards.
    points.push(
      `<trkpt lat="${(60.17 + (t * 3) / 111_195).toFixed(7)}" lon="24.9400000"><ele>${(10 + t * 0.01).toFixed(1)}</ele><time>${time}</time>` +
        `<extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>${140 + (t % 10)}</gpxtpx:hr><gpxtpx:cad>88</gpxtpx:cad></gpxtpx:TrackPointExtension></extensions></trkpt>`,
    );
  }
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="TestWatch" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">` +
      `<trk><name>${options.name ?? "Morning Run"}</name><type>${options.type ?? "running"}</type><trkseg>${points.join("")}</trkseg></trk></gpx>`,
  );
}

export function buildTcx(options: { start: Date; seconds: number }): Buffer {
  const points = [];
  for (let t = 0; t <= options.seconds; t += 2) {
    const time = new Date(options.start.getTime() + t * 1000).toISOString();
    points.push(
      `<Trackpoint><Time>${time}</Time><Position><LatitudeDegrees>60.17</LatitudeDegrees><LongitudeDegrees>24.94</LongitudeDegrees></Position>` +
        `<AltitudeMeters>12</AltitudeMeters><DistanceMeters>${t * 7}</DistanceMeters><HeartRateBpm><Value>150</Value></HeartRateBpm><Cadence>90</Cadence>` +
        `<Extensions><ns3:TPX><ns3:Speed>7</ns3:Speed><ns3:Watts>210</ns3:Watts></ns3:TPX></Extensions></Trackpoint>`,
    );
  }
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">` +
      `<Activities><Activity Sport="Biking"><Id>${options.start.toISOString()}</Id><Lap StartTime="${options.start.toISOString()}">` +
      `<TotalTimeSeconds>${options.seconds}</TotalTimeSeconds><DistanceMeters>${options.seconds * 7}</DistanceMeters><Calories>400</Calories>` +
      `<AverageHeartRateBpm><Value>150</Value></AverageHeartRateBpm><TriggerMethod>Manual</TriggerMethod><Track>${points.join("")}</Track></Lap>` +
      `<Creator><Name>Edge 540</Name><UnitId>12345</UnitId></Creator></Activity></Activities></TrainingCenterDatabase>`,
  );
}


export { buildZip } from "../src/zip.js";
