import type { PrescribedExercise, PrescribedSet, StrengthPrescription } from "./strength-plan.js";

/**
 * Ready-made strength programs. These are our own write-ups of well-known public training
 * schemes (linear progression, upper/lower, push/pull/legs, a 5-3-1 rep wave): our wording, our
 * numbers. Main lifts are given as a percent of the training max (update_max), so the weights
 * follow the user's maxes; other exercises are given by repetitions and effort, and the gym screen
 * fills in the weight from last time.
 */

export interface ProgramWorkout {
  name: string;
  exercises: StrengthPrescription;
}

export interface StrengthProgram {
  id: string;
  name: string;
  summary: string;
  about: string[];
  level: "beginner" | "intermediate";
  daysPerWeek: number;
  weeks: number;
  /** About how long a session takes, in minutes. */
  sessionMinutes: number;
  equipment: string[];
  /** Exercises whose maxes set the weights: [exerciseId, name]. */
  mainLifts: Array<[string, string]>;
  /** The workout of `day` (1 … daysPerWeek) in `week` (1 … weeks). */
  workout(week: number, day: number): ProgramWorkout;
}

const SQUAT: [string, string] = ["Barbell_Squat", "Back squat"];
const BENCH: [string, string] = ["Barbell_Bench_Press_-_Medium_Grip", "Bench press"];
const DEADLIFT: [string, string] = ["Barbell_Deadlift", "Deadlift"];
const PRESS: [string, string] = ["Standing_Military_Press", "Overhead press"];

const rpe = (value: number): Pick<PrescribedSet, "target"> => ({ target: { scale: "rpe", value } });

/** A main lift: warm-ups, then work sets at a percent of the training max. */
function main([exerciseId, name]: [string, string], work: Array<[percent: number, reps: number, amrap?: boolean]>, options: { warmUp?: boolean; restSeconds?: number; note?: string } = {}): PrescribedExercise {
  const top = Math.max(...work.map(([percent]) => percent));
  const warmUps: PrescribedSet[] =
    options.warmUp === false
      ? []
      : [
          { setType: "warm_up", reps: 5, load: { percent: Math.round(top * 0.5), basis: "trainingMax" } },
          { setType: "warm_up", reps: 3, load: { percent: Math.round(top * 0.7), basis: "trainingMax" } },
        ];
  return {
    exerciseId,
    name,
    ...(options.note ? { note: options.note } : {}),
    restSeconds: options.restSeconds ?? 180,
    sets: [...warmUps, ...work.map(([percent, reps, amrap]): PrescribedSet => ({ reps, ...(amrap ? { amrap: true } : {}), load: { percent, basis: "trainingMax" } }))],
  };
}

/** An exercise by repetitions and effort, no set weight. */
function accessory(exerciseId: string, name: string, sets: number, reps: number, options: { repsMax?: number; rpe?: number; restSeconds?: number; supersetGroup?: string; perSide?: boolean; note?: string } = {}): PrescribedExercise {
  return {
    exerciseId,
    name,
    ...(options.note ? { note: options.note } : {}),
    ...(options.supersetGroup ? { supersetGroup: options.supersetGroup } : {}),
    ...(options.perSide ? { perSide: true } : {}),
    restSeconds: options.restSeconds ?? 90,
    sets: Array.from({ length: sets }, (): PrescribedSet => ({ reps, ...(options.repsMax ? { repsMax: options.repsMax } : {}), ...(options.rpe ? rpe(options.rpe) : {}) })),
  };
}

function timed(exerciseId: string, name: string, sets: number, seconds: number): PrescribedExercise {
  return { exerciseId, name, restSeconds: 60, trackingType: "duration", sets: Array.from({ length: sets }, () => ({ durationS: seconds })) };
}

const times = <T>(count: number, value: T): T[] => Array.from({ length: count }, () => value);

// ----------------------------------------------------------------- beginner barbell, 3 days

const beginner: StrengthProgram = {
  id: "beginner-barbell-3",
  name: "Beginner barbell, three days",
  summary: "Two full-body workouts, A and B, taken in turn. A little more weight each week on the squat, presses and pulls.",
  about: [
    "Three sessions a week on days that are not back to back. Workouts A and B alternate, so one week is A-B-A and the next B-A-B.",
    "Main lifts are three sets of five. Their weights start at 75% of your training max and go up about 2% of it each week.",
    "If a set of five no longer goes, repeat that week's weight next time, or lower your max a little.",
  ],
  level: "beginner",
  daysPerWeek: 3,
  weeks: 12,
  sessionMinutes: 60,
  equipment: ["barbell", "rack", "bench", "pull-up bar"],
  mainLifts: [SQUAT, BENCH, PRESS, DEADLIFT, ["Bent_Over_Barbell_Row", "Barbell row"]],
  workout(week, day) {
    const percent = 75 + 2 * (week - 1);
    const isA = ((week - 1) * 3 + (day - 1)) % 2 === 0;
    const fives = times(3, [percent, 5] as [number, number]);
    return isA
      ? {
          name: "Full body A",
          exercises: [main(SQUAT, fives), main(BENCH, fives), main(["Bent_Over_Barbell_Row", "Barbell row"], fives, { warmUp: false, restSeconds: 120 }), timed("Plank", "Plank", 3, 30)],
        }
      : {
          name: "Full body B",
          exercises: [main(SQUAT, fives), main(PRESS, fives), main(DEADLIFT, [[percent, 5]]), accessory("Chin-Up", "Chin-up", 3, 5, { repsMax: 8, rpe: 8, restSeconds: 120 })],
        };
  },
};

// ----------------------------------------------------------------- upper / lower, 4 days

const WAVE_8 = [70, 72.5, 75, 65, 72.5, 75, 77.5, 65];

const upperLower: StrengthProgram = {
  id: "upper-lower-4",
  name: "Upper / lower, four days",
  summary: "Two upper-body and two lower-body days a week: one heavier main lift each day, then muscle-building work.",
  about: [
    "Four sessions a week, for example Monday, Tuesday, Thursday and Friday.",
    "Each day starts with one main lift at a percent of your training max. Weeks 4 and 8 are lighter, to recover.",
    "The other exercises are given by repetitions and effort (RPE 8 means about two repetitions left in reserve); pick a weight that gets you there.",
  ],
  level: "intermediate",
  daysPerWeek: 4,
  weeks: 8,
  sessionMinutes: 70,
  equipment: ["barbell", "rack", "bench", "dumbbells", "cable", "leg machines"],
  mainLifts: [BENCH, SQUAT, PRESS, DEADLIFT],
  workout(week, day) {
    const percent = WAVE_8[week - 1] ?? 70;
    const sets = week % 4 === 0 ? 3 : 4;
    const work = times(sets, [percent, 6] as [number, number]);
    switch (day) {
      case 1:
        return {
          name: "Upper A",
          exercises: [
            main(BENCH, work),
            accessory("Bent_Over_Barbell_Row", "Barbell row", 4, 8, { rpe: 8, restSeconds: 120 }),
            accessory("Incline_Dumbbell_Press", "Incline dumbbell press", 3, 10, { rpe: 8 }),
            accessory("Wide-Grip_Lat_Pulldown", "Lat pulldown", 3, 10, { rpe: 8 }),
            accessory("Triceps_Pushdown", "Triceps pushdown", 3, 12, { supersetGroup: "A", restSeconds: 60 }),
            accessory("Dumbbell_Bicep_Curl", "Dumbbell curl", 3, 12, { supersetGroup: "A", restSeconds: 60 }),
          ],
        };
      case 2:
        return {
          name: "Lower A",
          exercises: [
            main(SQUAT, work),
            accessory("Romanian_Deadlift", "Romanian deadlift", 3, 8, { rpe: 8, restSeconds: 120 }),
            accessory("Leg_Press", "Leg press", 3, 10, { rpe: 8 }),
            accessory("Lying_Leg_Curls", "Lying leg curl", 3, 12),
            accessory("Standing_Calf_Raises", "Standing calf raise", 4, 12, { restSeconds: 60 }),
            accessory("Hanging_Leg_Raise", "Hanging leg raise", 3, 10, { restSeconds: 60 }),
          ],
        };
      case 3:
        return {
          name: "Upper B",
          exercises: [
            main(PRESS, work),
            accessory("Pullups", "Pull-up", 4, 6, { repsMax: 10, rpe: 8, restSeconds: 120 }),
            accessory("Close-Grip_Barbell_Bench_Press", "Close-grip bench press", 3, 8, { rpe: 8 }),
            accessory("Seated_Cable_Rows", "Seated cable row", 3, 10),
            accessory("Face_Pull", "Face pull", 3, 15, { supersetGroup: "A", restSeconds: 60 }),
            accessory("Side_Lateral_Raise", "Lateral raise", 3, 15, { supersetGroup: "A", restSeconds: 60 }),
          ],
        };
      default:
        return {
          name: "Lower B",
          exercises: [
            main(DEADLIFT, times(Math.max(2, sets - 1), [percent, 5] as [number, number])),
            accessory("Front_Squat_Clean_Grip", "Front squat", 3, 8, { rpe: 7, restSeconds: 150 }),
            accessory("Dumbbell_Lunges", "Dumbbell lunge", 3, 10, { perSide: true }),
            accessory("Leg_Extensions", "Leg extension", 3, 12),
            accessory("Standing_Calf_Raises", "Standing calf raise", 4, 12, { restSeconds: 60 }),
            timed("Plank", "Plank", 3, 45),
          ],
        };
    }
  },
};

// ----------------------------------------------------------------- push / pull / legs, 3 days

const pushPullLegs: StrengthProgram = {
  id: "push-pull-legs-3",
  name: "Push, pull, legs",
  summary: "Pressing muscles one day, pulling muscles the next, legs on the third. Moderate weights, more repetitions.",
  about: [
    "Three sessions a week. Done twice through in a week (six sessions) it also works: plan the program twice, or ask your assistant.",
    "The first lift of each day is set from your training max, starting at 65% for sets of eight and rising about 2% a week.",
    "Everything else is by repetitions and effort; add weight when every set reaches the top of its range.",
  ],
  level: "beginner",
  daysPerWeek: 3,
  weeks: 8,
  sessionMinutes: 60,
  equipment: ["barbell", "rack", "bench", "dumbbells", "cable", "leg press"],
  mainLifts: [BENCH, DEADLIFT, SQUAT],
  workout(week, day) {
    const percent = 65 + 2 * (week - 1);
    if (day === 1)
      return {
        name: "Push",
        exercises: [
          main(BENCH, times(4, [percent, 8] as [number, number])),
          accessory("Standing_Military_Press", "Overhead press", 3, 8, { rpe: 8, restSeconds: 120 }),
          accessory("Incline_Dumbbell_Press", "Incline dumbbell press", 3, 10, { repsMax: 12 }),
          accessory("Side_Lateral_Raise", "Lateral raise", 3, 15, { restSeconds: 60 }),
          accessory("Triceps_Pushdown", "Triceps pushdown", 3, 12, { restSeconds: 60 }),
        ],
      };
    if (day === 2)
      return {
        name: "Pull",
        exercises: [
          main(DEADLIFT, times(3, [percent + 5, 5] as [number, number])),
          accessory("Pullups", "Pull-up", 3, 6, { repsMax: 10, rpe: 8, restSeconds: 120 }),
          accessory("Bent_Over_Barbell_Row", "Barbell row", 3, 8, { rpe: 8 }),
          accessory("Face_Pull", "Face pull", 3, 15, { restSeconds: 60 }),
          accessory("Dumbbell_Bicep_Curl", "Dumbbell curl", 3, 12, { restSeconds: 60 }),
        ],
      };
    return {
      name: "Legs",
      exercises: [
        main(SQUAT, times(4, [percent, 8] as [number, number])),
        accessory("Romanian_Deadlift", "Romanian deadlift", 3, 10, { rpe: 8, restSeconds: 120 }),
        accessory("Leg_Press", "Leg press", 3, 12),
        accessory("Lying_Leg_Curls", "Lying leg curl", 3, 12),
        accessory("Standing_Calf_Raises", "Standing calf raise", 4, 15, { restSeconds: 60 }),
        timed("Plank", "Plank", 3, 45),
      ],
    };
  },
};

// ----------------------------------------------------------------- 5-3-1 wave, 4 days

/** Percent of the training max and reps for the three work sets of each week of a four-week wave. */
const WAVE: Array<Array<[number, number, boolean?]>> = [
  [[65, 5], [75, 5], [85, 5, true]],
  [[70, 3], [80, 3], [90, 3, true]],
  [[75, 5], [85, 3], [95, 1, true]],
  [[40, 5], [50, 5], [60, 5]],
];

const wave: StrengthProgram = {
  id: "wave-4",
  name: "Four-week waves, four days",
  summary: "One main lift a day in a 5-3-1 rep wave over three weeks, then a light week. Three waves, each a little heavier.",
  about: [
    "Four sessions a week: overhead press, deadlift, bench press and squat days.",
    "Week 1 is sets of five, week 2 sets of three, week 3 builds to one heavy set; the last set of each is as many good repetitions as you can (stop one short of failing). Week 4 is light.",
    "Each new wave adds about 2% of the training max to upper-body lifts and 4% to lower-body lifts. Raise your max with update_max if your last sets go well past the target.",
    "After the main lift: five sets of ten at half the training max, then a pull and a core exercise.",
  ],
  level: "intermediate",
  daysPerWeek: 4,
  weeks: 12,
  sessionMinutes: 60,
  equipment: ["barbell", "rack", "bench", "pull-up bar", "dip bars"],
  mainLifts: [PRESS, DEADLIFT, BENCH, SQUAT],
  workout(week, day) {
    const cycle = Math.floor((week - 1) / 4);
    const weekOfWave = (week - 1) % 4;
    const lift = [PRESS, DEADLIFT, BENCH, SQUAT][day - 1] ?? SQUAT;
    const upper = lift === PRESS || lift === BENCH;
    const bump = cycle * (upper ? 2 : 4);
    const deload = weekOfWave === 3;
    const work = WAVE[weekOfWave]!.map(([percent, reps, amrap]): [number, number, boolean?] => (amrap ? [percent + bump, reps, true] : [percent + bump, reps]));
    const extra: PrescribedExercise[] = deload
      ? []
      : [{ ...main(lift, times(5, [50 + bump, 10] as [number, number]), { warmUp: false, restSeconds: 90 }), note: "Five sets of ten, lighter" }];
    const assistance: PrescribedExercise[] = upper
      ? [accessory("Chin-Up", "Chin-up", 3, 6, { repsMax: 10, rpe: 8 }), accessory("Dips_-_Triceps_Version", "Dip", 3, 8, { repsMax: 12, rpe: 8 })]
      : [accessory("Seated_Cable_Rows", "Seated cable row", 3, 10), accessory("Hanging_Leg_Raise", "Hanging leg raise", 3, 10, { restSeconds: 60 })];
    return { name: `${lift[1]} day`, exercises: [main(lift, work, { warmUp: !deload }), ...extra, ...assistance] };
  },
};

export const STRENGTH_PROGRAMS: readonly StrengthProgram[] = [beginner, pushPullLegs, upperLower, wave];

export function findProgram(id: string): StrengthProgram | undefined {
  return STRENGTH_PROGRAMS.find((program) => program.id === id);
}

/** ISO weekday, 1 = Monday … 7 = Sunday, of a YYYY-MM-DD date. */
export function isoWeekday(date: string): number {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

function plusDays(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/**
 * Where each session of a program falls: from the start date on, each chosen weekday takes the
 * next session. Session `index` is 0-based; week and day are 1-based.
 */
export function programCalendar(program: Pick<StrengthProgram, "daysPerWeek" | "weeks">, startDate: string, weekdays: number[]): Array<{ index: number; week: number; day: number; date: string }> {
  const days = new Set(weekdays);
  const total = program.daysPerWeek * program.weeks;
  const out: Array<{ index: number; week: number; day: number; date: string }> = [];
  for (let date = startDate, guard = 0; out.length < total && guard < 7 * program.weeks * 4; date = plusDays(date, 1), guard++) {
    if (!days.has(isoWeekday(date))) continue;
    const index = out.length;
    out.push({ index, week: Math.floor(index / program.daysPerWeek) + 1, day: (index % program.daysPerWeek) + 1, date });
  }
  return out;
}

/** A program's weekdays as most people would pick them. */
export function defaultWeekdays(daysPerWeek: number): number[] {
  return ({ 2: [1, 4], 3: [1, 3, 5], 4: [1, 2, 4, 5], 5: [1, 2, 3, 5, 6], 6: [1, 2, 3, 4, 5, 6] } as Record<number, number[]>)[daysPerWeek] ?? [1, 3, 5];
}
