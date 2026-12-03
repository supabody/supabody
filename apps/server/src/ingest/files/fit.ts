import { Decoder, Profile, Stream } from "@garmin/fitsdk";
import { toSport, toSubSport } from "@dynadash/shared";
import type { CanonicalLap, CanonicalStrengthExercise, CanonicalWorkout, SourceDevice } from "../canonical.js";
import type { Streams } from "../streams.js";

/** Seconds between the Unix epoch and the FIT epoch (1989-12-31T00:00:00Z). */
const FIT_EPOCH_S = 631_065_600;
const SEMICIRCLE_TO_DEG = 180 / 2 ** 31;

type Mesg = Record<string, unknown>;

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const date = (value: unknown): Date | null => (value instanceof Date && !Number.isNaN(value.getTime()) ? value : null);
const str = (value: unknown): string | null => (typeof value === "string" ? value : typeof value === "number" ? String(value) : null);
const deg = (value: unknown): number | null => {
  const semicircles = num(value);
  return semicircles === null ? null : semicircles * SEMICIRCLE_TO_DEG;
};

export class UnsupportedFileError extends Error {}

const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([a-zA-Z])([0-9])/g, "$1_$2").toLowerCase();
const sentence = (name: string) => {
  const words = snake(name).replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/**
 * Strength sets (FIT `set` messages) as exercises: consecutive active sets of the
 * same exercise form one exercise. Rest "sets" are left out. FIT knows neither
 * warm-up/drop/failure sets nor effort ratings, so those stay unset. A weight of
 * zero is what devices write when none was entered, so it is read as not recorded.
 */
export function strengthFromSets(sets: Mesg[]): CanonicalStrengthExercise[] {
  const types = Profile.types as Record<string, Record<string, string> | undefined>;
  const exercises: Array<CanonicalStrengthExercise & { key: string }> = [];
  for (const set of sets) {
    if (set.setType !== "active") continue;
    const category = Array.isArray(set.category) && typeof set.category[0] === "string" && set.category[0] !== "unknown" ? set.category[0] : null;
    const subtypeNumber = Array.isArray(set.categorySubtype) ? num(set.categorySubtype[0]) : null;
    const subtype = category && subtypeNumber !== null ? (types[`${category}ExerciseName`]?.[String(subtypeNumber)] ?? null) : null;
    const key = `${category}:${subtype}`;
    let exercise = exercises.at(-1);
    if (!exercise || exercise.key !== key) {
      exercise = {
        key,
        name: subtype ? sentence(subtype) : category ? sentence(category) : "Unknown exercise",
        canonicalExerciseId: category ? `fit:${snake(category)}${subtype ? `:${snake(subtype)}` : ""}` : null,
        sets: [],
      };
      exercises.push(exercise);
    }
    const weight = num(set.weight);
    const reps = num(set.repetitions);
    exercise.sets.push({
      setType: "normal",
      loadType: "external",
      reps: reps !== null && reps > 0 ? reps : null,
      weightKg: weight !== null && weight > 0 ? weight : null,
      durationS: num(set.duration),
    });
  }
  return exercises.map(({ key: _key, ...exercise }) => exercise);
}

/**
 * Parses a FIT activity file into one workout per session (multisport files have
 * several). Throws UnsupportedFileError for FIT files that are not activities.
 */
export function parseFit(file: Buffer): CanonicalWorkout[] {
  const stream = Stream.fromBuffer(file);
  if (!Decoder.isFIT(stream)) throw new UnsupportedFileError("Not a FIT file");
  const decoder = new Decoder(stream);
  const { messages, errors } = decoder.read();
  const m = messages as unknown as Record<string, Mesg[] | undefined>;
  const records = m.recordMesgs ?? [];
  const sessions = m.sessionMesgs ?? [];
  if (records.length === 0 && sessions.length === 0) {
    if (errors.length) throw new Error(`Could not read FIT file: ${errors[0]!.message}`);
    const type = str(m.fileIdMesgs?.[0]?.type) ?? "unknown";
    throw new UnsupportedFileError(`FIT file of type "${type}" contains no activity`);
  }

  const fileId = m.fileIdMesgs?.[0] ?? {};
  const serial = str(fileId.serialNumber);
  const manufacturer = str(fileId.manufacturer);
  const device: SourceDevice = {
    serial,
    manufacturer,
    model: str(fileId.garminProduct) ?? str(fileId.productName) ?? str(fileId.product),
  };
  const created = date(fileId.timeCreated);

  // The activity message carries the local wall-clock time, which gives the UTC offset.
  const activity = m.activityMesgs?.[0];
  const activityAt = date(activity?.timestamp);
  const local = activity?.localTimestamp;
  const localSeconds = local instanceof Date ? local.getTime() / 1000 - FIT_EPOCH_S : num(local);
  let utcOffsetSeconds: number | null = null;
  if (activityAt && localSeconds !== null) {
    const offset = localSeconds + FIT_EPOCH_S - activityAt.getTime() / 1000;
    // Offsets are whole quarter hours within ±14 h; anything else is a device glitch.
    if (Math.abs(offset) <= 14 * 3600) utcOffsetSeconds = Math.round(offset / 900) * 900;
  }

  const timed = records.flatMap((record) => {
    const at = date(record.timestamp);
    return at ? [{ at, record }] : [];
  });

  const sessionList: Mesg[] = sessions.length ? sessions : [{}];
  return sessionList.flatMap((session, index) => {
    const first = timed[0]?.at;
    const last = timed.at(-1)?.at;
    const startAt = date(session.startTime) ?? first;
    if (!startAt) return [];
    const elapsed = num(session.totalElapsedTime);
    const endAt = elapsed !== null ? new Date(startAt.getTime() + elapsed * 1000) : (last ?? startAt);
    const inSession = sessions.length > 1 ? timed.filter(({ at }) => at >= startAt && at <= endAt) : timed;

    const column = (pick: (record: Mesg) => number | null) => Float64Array.from(inSession, ({ record }) => pick(record) ?? NaN);
    const cadence = (mesg: Mesg, base: string, fraction: string) => {
      const whole = num(mesg[base]);
      return whole === null ? null : whole + (num(mesg[fraction]) ?? 0);
    };
    const streams: Streams = inSession.length
      ? {
          elapsed_s: Float64Array.from(inSession, ({ at }) => (at.getTime() - startAt.getTime()) / 1000),
          heart_rate: column((r) => num(r.heartRate)),
          power: column((r) => num(r.power)),
          speed: column((r) => num(r.enhancedSpeed) ?? num(r.speed)),
          cadence: column((r) => cadence(r, "cadence", "fractionalCadence")),
          altitude: column((r) => num(r.enhancedAltitude) ?? num(r.altitude)),
          distance: column((r) => num(r.distance)),
          lat: column((r) => deg(r.positionLat)),
          lng: column((r) => deg(r.positionLong)),
          temperature: column((r) => num(r.temperature)),
        }
      : {};

    const laps: CanonicalLap[] = (m.lapMesgs ?? []).flatMap((lap) => {
      const lapStart = date(lap.startTime);
      if (!lapStart || (sessions.length > 1 && (lapStart < startAt || lapStart > endAt))) return [];
      return [
        {
          startAt: lapStart,
          elapsedTimeS: num(lap.totalElapsedTime),
          movingTimeS: num(lap.totalTimerTime),
          distanceM: num(lap.totalDistance),
          avgHrBpm: num(lap.avgHeartRate),
          maxHrBpm: num(lap.maxHeartRate),
          avgPowerW: num(lap.avgPower),
          avgSpeedMps: num(lap.enhancedAvgSpeed) ?? num(lap.avgSpeed),
          avgCadenceRpm: cadence(lap, "avgCadence", "avgFractionalCadence"),
          elevationGainM: num(lap.totalAscent),
          triggerMethod: str(lap.lapTrigger)?.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase() ?? null,
        },
      ];
    });

    const sets = (m.setMesgs ?? []).filter((set) => {
      const at = date(set.startTime) ?? date(set.timestamp);
      return sessions.length <= 1 || (at !== null && at >= startAt && at <= endAt);
    });
    const strength = strengthFromSets(sets);

    const work = num(session.totalWork);
    // A stable id for re-uploads of the same file: device serial + creation time + session.
    const idBase = serial && created ? `${serial}:${created.getTime() / 1000}` : `${startAt.getTime() / 1000}`;
    const workout: CanonicalWorkout = {
      externalId: `fit:${idBase}:${index}`,
      startAt,
      endAt,
      utcOffsetSeconds,
      entryMethod: "file",
      device,
      sport: toSport(session.sport),
      subSport: toSubSport(session.subSport),
      summary: {
        elapsedTimeS: elapsed,
        movingTimeS: num(session.totalTimerTime),
        distanceM: num(session.totalDistance),
        elevationGainM: num(session.totalAscent),
        elevationLossM: num(session.totalDescent),
        avgHrBpm: num(session.avgHeartRate),
        maxHrBpm: num(session.maxHeartRate),
        avgPowerW: num(session.avgPower),
        maxPowerW: num(session.maxPower),
        normalizedPowerW: num(session.normalizedPower),
        avgSpeedMps: num(session.enhancedAvgSpeed) ?? num(session.avgSpeed),
        maxSpeedMps: num(session.enhancedMaxSpeed) ?? num(session.maxSpeed),
        avgCadenceRpm: cadence(session, "avgCadence", "avgFractionalCadence"),
        maxCadenceRpm: num(session.maxCadence),
        energyKcal: num(session.totalCalories),
        workKj: work === null ? null : work / 1000,
        avgTemperatureC: num(session.avgTemperature),
        poolLengthM: num(session.poolLength),
        startLat: deg(session.startPositionLat),
        startLng: deg(session.startPositionLong),
        providerTrainingStress: num(session.trainingStressScore),
      },
      laps,
      streams,
      // Only when the file has sets: a file without them must not clear exercises stored earlier.
      ...(strength.length ? { strength } : {}),
    };
    return [workout];
  });
}
