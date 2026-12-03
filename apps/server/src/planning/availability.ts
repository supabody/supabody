import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { WEEKDAYS, type Weekday, trainingAvailability } from "../db/schema/index.js";

export type AvailabilityRow = typeof trainingAvailability.$inferSelect;

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
}

export function availabilityView(row: AvailabilityRow) {
  const days = [...row.days].sort((a, b) => WEEKDAYS.indexOf(a.day) - WEEKDAYS.indexOf(b.day));
  const minutes = days.map((day) => day.maxMinutes);
  return {
    days,
    restDays: WEEKDAYS.filter((day) => !days.some((available) => available.day === day)),
    longSessionDay: row.longSessionDay,
    weeklyHours: row.weeklyHours,
    // The total the days allow, when every day has a limit.
    maxWeeklyHours: minutes.length && minutes.every((value) => value !== null) ? Math.round((minutes.reduce<number>((sum, value) => sum + value!, 0) / 60) * 2) / 2 : null,
    notes: row.notes,
    updatedAt: row.updatedAt.toISOString(),
  };
}
export type AvailabilityView = ReturnType<typeof availabilityView>;

export async function readAvailability(db: Db, userId: string): Promise<AvailabilityView | null> {
  const [row] = await db.select().from(trainingAvailability).where(eq(trainingAvailability.userId, userId));
  return row ? availabilityView(row) : null;
}

/** Hours a week to plan for: the total the user gave, else what their days add up to. */
export function availableHours(availability: AvailabilityView | null): number | null {
  return availability?.weeklyHours ?? availability?.maxWeeklyHours ?? null;
}

/** Workouts that fall on a rest day or run past the day's limit. Advice only: the user may have said otherwise for that week. */
export function availabilityWarnings(availability: AvailabilityView | null, workouts: Array<{ date: string; name: string; durationS: number | null }>): string[] {
  if (!availability) return [];
  const warnings: string[] = [];
  const perDay = new Map<string, { minutes: number; names: string[] }>();
  for (const workout of workouts) {
    const day = perDay.get(workout.date) ?? { minutes: 0, names: [] };
    day.minutes += (workout.durationS ?? 0) / 60;
    day.names.push(workout.name);
    perDay.set(workout.date, day);
  }
  for (const [date, day] of [...perDay].sort(([a], [b]) => a.localeCompare(b))) {
    const weekday = weekdayOf(date);
    const available = availability.days.find((candidate) => candidate.day === weekday);
    if (!available) warnings.push(`${date} (${weekday}) is a rest day in the user's usual week: ${day.names.join(", ")}.`);
    else if (available.maxMinutes !== null && day.minutes > available.maxMinutes) warnings.push(`${date} (${weekday}): ${Math.round(day.minutes)} min planned, more than the ${available.maxMinutes} min the user usually has.`);
  }
  return warnings;
}
