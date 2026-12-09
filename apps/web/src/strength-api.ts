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

export const strengthApi = {
  active: () => request<{ session: StrengthSessionView | null }>("/api/strength/session"),
  session: (id: string) => request<{ session: StrengthSessionView }>(`/api/strength/sessions/${id}`),
  start: (from: { plannedWorkoutId?: string; templateId?: string; name?: string }) => request<{ session: StrengthSessionView }>("/api/strength/sessions", json("POST", from)),
  save: (id: string, version: number, state: SessionState, name?: string) => request<{ session: StrengthSessionView }>(`/api/strength/sessions/${id}`, json("PUT", { version, state, ...(name ? { name } : {}) })),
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
  last: (keys: string[]) => request<{ last: Record<string, LastTime> }>("/api/strength/exercises/last", json("POST", { keys })),
};
