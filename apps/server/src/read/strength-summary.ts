import { MUSCLES, type Muscle, type MuscleGroup, muscleGroupOf } from "@supabody/shared";
import { and, asc, eq, gte, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { events, plannedWorkouts, strengthExercises, strengthSets, workoutDetails } from "../db/schema/index.js";
import { findLibraryExercise } from "../exercises/library.js";
import { addDays } from "../ingest/time.js";
import { weekStart } from "../metrics/weight-trend.js";
import { exactLibraryMatch } from "./exercises.js";
import { countedWorkouts } from "./training.js";

/**
 * Strength training week by week: work sets per muscle and per muscle group, volume, and how the
 * planned strength days went. A set counts fully for each primary muscle of its exercise and half
 * for each secondary muscle (a common way to count weekly sets). Exercises the library does not
 * know count towards no muscle; they are listed so the assistant can say so.
 */

const round1 = (value: number) => Math.round(value * 10) / 10;

interface Bucket {
  weekStart: string;
  workouts: number;
  workSets: number;
  volumeKg: number | null;
  setsByMuscle: Partial<Record<Muscle, number>>;
  setsByMuscleGroup: Partial<Record<MuscleGroup, number>>;
  planned: { planned: number; completed: number; skipped: number; missed: number };
}

const emptyBucket = (start: string): Bucket => ({ weekStart: start, workouts: 0, workSets: 0, volumeKg: null, setsByMuscle: {}, setsByMuscleGroup: {}, planned: { planned: 0, completed: 0, skipped: 0, missed: 0 } });

function addMuscle(bucket: Pick<Bucket, "setsByMuscle" | "setsByMuscleGroup">, muscle: Muscle, amount: number) {
  bucket.setsByMuscle[muscle] = round1((bucket.setsByMuscle[muscle] ?? 0) + amount);
  const group = muscleGroupOf(muscle);
  bucket.setsByMuscleGroup[group] = round1((bucket.setsByMuscleGroup[group] ?? 0) + amount);
}

export async function getStrengthSummary(db: Db, userId: string, from: string, to: string) {
  const rows = await db
    .select({
      eventId: events.id,
      date: events.localDate,
      name: strengthExercises.name,
      canonicalExerciseId: strengthExercises.canonicalExerciseId,
      setType: strengthSets.setType,
      loadType: strengthSets.loadType,
      reps: strengthSets.reps,
      weightKg: strengthSets.weightKg,
    })
    .from(strengthExercises)
    .innerJoin(events, eq(events.id, strengthExercises.eventId))
    .innerJoin(workoutDetails, eq(workoutDetails.eventId, events.id))
    .innerJoin(strengthSets, eq(strengthSets.exerciseId, strengthExercises.id))
    .where(countedWorkouts(userId, from, to))
    .orderBy(asc(events.localDate));
  const planned = await db
    .select({ date: plannedWorkouts.scheduledDate, status: plannedWorkouts.status })
    .from(plannedWorkouts)
    .where(and(eq(plannedWorkouts.userId, userId), eq(plannedWorkouts.subSport, "strength_training"), gte(plannedWorkouts.scheduledDate, from), lte(plannedWorkouts.scheduledDate, to)));

  const weeks = new Map<string, Bucket>();
  for (let start = weekStart(from); start <= to; start = addDays(start, 7)) weeks.set(start, emptyBucket(start));
  const bucketOf = (date: string) => weeks.get(weekStart(date)) ?? weeks.set(weekStart(date), emptyBucket(weekStart(date))).get(weekStart(date))!;
  const total = { workouts: 0, workSets: 0, volumeKg: null as number | null, setsByMuscle: {} as Partial<Record<Muscle, number>>, setsByMuscleGroup: {} as Partial<Record<MuscleGroup, number>> };
  const unknown = new Map<string, number>();
  const counted = new Set<string>();
  const muscles = new Map<string, { primary: Muscle[]; secondary: Muscle[] } | null>();

  for (const row of rows) {
    const bucket = bucketOf(row.date);
    if (!counted.has(row.eventId)) {
      counted.add(row.eventId);
      bucket.workouts++;
      total.workouts++;
    }
    if (row.setType === "warm_up") continue;
    bucket.workSets++;
    total.workSets++;
    if (row.loadType === "external" && row.weightKg && row.reps) {
      bucket.volumeKg = round1((bucket.volumeKg ?? 0) + row.weightKg * row.reps);
      total.volumeKg = round1((total.volumeKg ?? 0) + row.weightKg * row.reps);
    }
    const key = row.canonicalExerciseId ?? row.name.toLowerCase();
    if (!muscles.has(key)) {
      const library = (row.canonicalExerciseId ? findLibraryExercise(row.canonicalExerciseId) : undefined) ?? exactLibraryMatch(row.name);
      muscles.set(key, library ? { primary: library.primaryMuscles, secondary: library.secondaryMuscles } : null);
    }
    const known = muscles.get(key);
    if (!known) {
      unknown.set(row.name, (unknown.get(row.name) ?? 0) + 1);
      continue;
    }
    for (const muscle of known.primary) {
      addMuscle(bucket, muscle, 1);
      addMuscle(total, muscle, 1);
    }
    for (const muscle of known.secondary) {
      addMuscle(bucket, muscle, 0.5);
      addMuscle(total, muscle, 0.5);
    }
  }
  for (const day of planned) bucketOf(day.date).planned[day.status]++;

  const weekCount = weeks.size || 1;
  return {
    from,
    to,
    counting: "A work set counts 1 for each primary muscle of its exercise and 0.5 for each secondary muscle. Warm-up sets are left out.",
    totals: total,
    averagePerWeek: {
      setsByMuscle: Object.fromEntries(MUSCLES.filter((muscle) => total.setsByMuscle[muscle]).map((muscle) => [muscle, round1(total.setsByMuscle[muscle]! / weekCount)])),
    },
    weeks: [...weeks.values()].sort((a, b) => a.weekStart.localeCompare(b.weekStart)),
    exercisesWithoutMuscles: [...unknown.entries()].map(([name, sets]) => ({ name, sets })),
  };
}
