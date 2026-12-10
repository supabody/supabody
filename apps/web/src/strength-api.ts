import type { SessionRating, SessionState, StrengthPrescription, StrengthSessionView } from "@supabody/shared";
import { request } from "./api.js";

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export interface ExerciseCredit {
  licence: string;
  licenceUrl: string | null;
  authors: string[];
  sourceUrl: string | null;
  basedOn: string | null;
  changes: string | null;
}
export interface ExerciseHit {
  exerciseId: string;
  name: string;
  source: "recent" | "library";
  muscleGroup?: string | null;
  equipment?: string | null;
  trackingType?: string;
  lastDate?: string;
  sessions?: number;
}
export interface ExerciseDetail {
  found: true;
  exerciseId: string;
  name: string;
  source: string;
  primaryMuscles?: string[];
  secondaryMuscles?: string[];
  muscleGroup?: string | null;
  equipment?: string | null;
  category?: string | null;
  level?: string | null;
  trackingType?: string;
  instructions?: string[];
  credit?: ExerciseCredit;
  media?: Array<{ kind: "image" | "video"; url: string; credit: ExerciseCredit }>;
  yourHistory: null | { sessions: number; lastDate: string; loggedAs: string };
}
export interface LastTime {
  date: string;
  sets: Array<{ weightKg: number | null; reps: number | null; durationS: number | null; distanceM: number | null }>;
}
export interface Favourite {
  id: string;
  name: string;
  description: string | null;
  exerciseCount: number;
  setCount: number;
  strength: StrengthPrescription;
  updatedAt: string;
}

export interface LiftMaxView {
  id: string;
  exerciseId: string;
  name: string;
  oneRepMaxKg: number;
  trainingMaxPct: number;
  trainingMaxKg: number;
  effectiveFrom: string;
  source: "assistant" | "web";
  estimatedFromHistory: { kg: number; date: string } | null;
  history: Array<{ effectiveFrom: string; oneRepMaxKg: number; trainingMaxPct: number }>;
}
export interface ProgramSummary {
  id: string;
  name: string;
  summary: string;
  about: string[];
  level: "beginner" | "intermediate";
  daysPerWeek: number;
  weeks: number;
  sessionMinutes: number;
  equipment: string[];
  mainLifts: Array<{ exerciseId: string; name: string }>;
  defaultWeekdays: number[];
  firstWeek?: Array<{ day: number; name: string; exercises: number; sets: number; prescription: StrengthPrescription }>;
}
export interface Enrollment {
  id: string;
  programId: string;
  name: string;
  startDate: string;
  endDate: string;
  weekdays: number[];
  week: number;
  weeks: number;
  completed: number;
  skipped: number;
  missed: number;
  sessions: number;
  next: { id: string; date: string; name: string } | null;
}
export interface StrengthWeek {
  weekStart: string;
  workouts: number;
  workSets: number;
  volumeKg: number | null;
  setsByMuscle: Partial<Record<string, number>>;
  setsByMuscleGroup: Partial<Record<string, number>>;
  planned: { planned: number; completed: number; skipped: number; missed: number };
}
export interface StrengthSummary {
  from: string;
  to: string;
  totals: { workouts: number; workSets: number; volumeKg: number | null; setsByMuscle: Partial<Record<string, number>>; setsByMuscleGroup: Partial<Record<string, number>> };
  weeks: StrengthWeek[];
  exercisesWithoutMuscles: Array<{ name: string; sets: number }>;
}
export interface ExerciseProgress {
  from: string;
  to: string;
  exercise: { name: string; canonicalExerciseId: string | null } | null;
  bestEstimatedOneRepMax: { kg: number; date: string; activityId: string } | null;
  sessions: Array<{ activityId: string; date: string; estimatedOneRepMaxKg: number | null; bestSet: { weightKg: number; reps: number | null } | null; volumeKg: number | null; maxReps: number | null; workSets: number }>;
}

export const strengthApi = {
  active: () => request<{ session: StrengthSessionView | null }>("/api/strength/session"),
  session: (id: string) => request<{ session: StrengthSessionView }>(`/api/strength/sessions/${id}`),
  start: (from: { plannedWorkoutId?: string; templateId?: string; name?: string }) => request<{ session: StrengthSessionView }>("/api/strength/sessions", json("POST", from)),
  /** With keepalive, the request is still sent when the page is closed or put away. */
  save: (id: string, version: number, state: SessionState, options: { keepalive?: boolean } = {}) =>
    request<{ session: StrengthSessionView }>(`/api/strength/sessions/${id}`, { ...json("PUT", { version, state }), ...(options.keepalive ? { keepalive: true } : {}) }),
  finish: (id: string, input: { version?: number; name?: string; rating?: SessionRating; notes?: string }) => request<{ activityId: string; changeId: number }>(`/api/strength/sessions/${id}/finish`, json("POST", input)),
  discard: (id: string) => request<{ discarded: true }>(`/api/strength/sessions/${id}/discard`, json("POST", {})),

  editDay: (id: string, input: { expectedVersion: number; name?: string; description?: string | null; strength: StrengthPrescription }) => request<unknown>(`/api/strength/plan/workouts/${id}`, json("PUT", input)),
  skipDay: (id: string, expectedVersion: number, unskip = false) => request<unknown>(`/api/strength/plan/workouts/${id}/skip`, json("POST", { expectedVersion, unskip })),
  moveDay: (id: string, expectedVersion: number, date: string) => request<unknown>(`/api/strength/plan/workouts/${id}/move`, json("POST", { expectedVersion, date })),
  addDay: (input: { date: string; name?: string; strength?: StrengthPrescription; templateId?: string }) => request<{ id: string }>("/api/strength/plan/workouts", json("POST", input)),

  favourites: () => request<{ favourites: Favourite[] }>("/api/strength/favourites"),
  saveFavourite: (input: { name: string; description?: string | null; strength: StrengthPrescription }) => request<{ id: string; changeId: number }>("/api/strength/favourites", json("POST", input)),
  removeFavourite: (id: string) => request<{ changeId: number }>(`/api/strength/favourites/${id}`, json("DELETE")),

  search: (q: string) => request<{ query: string; results: ExerciseHit[]; recent: boolean; hint?: string }>(`/api/strength/exercises?q=${encodeURIComponent(q)}`),
  exercise: (id: string) => request<ExerciseDetail>(`/api/strength/exercises/${encodeURIComponent(id)}`),
  progress: (id: string, days = 365) => request<ExerciseProgress>(`/api/strength/exercises/${encodeURIComponent(id)}/progress?days=${days}`),
  summary: (weeks: number) => request<StrengthSummary>(`/api/strength/summary?weeks=${weeks}`),

  maxes: () => request<{ maxes: LiftMaxView[]; weightStepKg: number; customWeightStep: boolean }>("/api/strength/maxes"),
  estimate: (exerciseId: string) => request<{ exerciseId: string; estimate: { kg: number; date: string } | null }>(`/api/strength/maxes/estimate/${encodeURIComponent(exerciseId)}`),
  setMax: (input: { exerciseId: string; oneRepMaxKg: number; trainingMaxPct?: number }) => request<{ changeId: number; updatedPlannedWorkouts: number }>("/api/strength/maxes", json("PUT", input)),
  removeMax: (exerciseId: string) => request<{ removed: number }>(`/api/strength/maxes/${encodeURIComponent(exerciseId)}`, json("DELETE")),
  setWeightStep: (weightStepKg: number | null) => request<{ weightStepKg: number; updatedPlannedWorkouts: number }>("/api/strength/weight-step", json("PUT", { weightStepKg })),

  programs: () => request<{ programs: ProgramSummary[]; current: Enrollment | null }>("/api/strength/programs"),
  program: (id: string) => request<{ today: string; program: ProgramSummary; missingMaxes: Array<{ exerciseId: string; name: string }>; current: Enrollment | null }>(`/api/strength/programs/${encodeURIComponent(id)}`),
  startProgram: (id: string, input: { startDate: string; weekdays: number[] }) => request<{ plannedWorkouts: number; leftOutBecauseDayHadStrengthWorkout?: string[] }>(`/api/strength/programs/${encodeURIComponent(id)}/start`, json("POST", input)),
  stopProgram: () => request<{ removedPlannedWorkouts: number }>("/api/strength/program/stop", json("POST", {})),

  last: (keys: string[]) => request<{ last: Record<string, LastTime> }>("/api/strength/exercises/last", json("POST", { keys })),
};
