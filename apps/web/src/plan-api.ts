import type { StrengthPrescription, WorkoutBlock, WorkoutThresholds } from "@supabody/shared";
import { type ActivitySummary, request } from "./api.js";

export interface PlannedTotals {
  durationS: number | null;
  distanceM: number | null;
  load: number | null;
}
export interface PlannedWorkout {
  id: string;
  date: string;
  timeOfDay: string | null;
  name: string;
  sport: string;
  subSport: string;
  status: "planned" | "completed" | "skipped" | "missed";
  statusNote: string | null;
  planId: string | null;
  structured: boolean;
  description: string | null;
  planned: PlannedTotals;
  completed: null | (PlannedTotals & { activityId: string; date: string; name: string | null; matchedBy: string | null });
  compliance: null | { durationPct: number | null; distancePct: number | null; loadPct: number | null };
  push: Array<{ provider: string; state: "pushed" | "failed"; pushedAt: string | null; warnings: string[]; error: string | null }>;
  /** Strength workouts: how many exercises and sets. */
  exerciseCount?: number;
  setCount?: number;
  source: "assistant" | "program" | "web";
  /** Changed by the user in this app: the assistant leaves it alone. */
  userModified: boolean;
  version: number;
}
export interface PlannedWorkoutDetail extends PlannedWorkout {
  environment: string | null;
  blocks: WorkoutBlock[] | null;
  strength?: StrengthPrescription | null;
  thresholds: WorkoutThresholds;
}
export interface Goal {
  id: string;
  kind: string;
  name: string;
  date: string | null;
  daysAway: number | null;
  sport: string | null;
  distanceM: number | null;
  priority: string | null;
  targetTimeS: number | null;
  course: { surface: string | null; profile: string | null; elevationGainM: number | null } | null;
  description: string | null;
  status: string;
}
export interface Plan {
  id: string;
  name: string;
  goalId: string | null;
  startDate: string;
  endDate: string;
  status: string;
  notes: string | null;
}
export interface PlanWeek {
  weekStart: string;
  workouts: number;
  completed: number;
  skipped: number;
  missed: number;
  /** Null when none of the week's workouts has a planned figure. */
  plannedDurationS: number | null;
  doneDurationS: number;
  plannedLoad: number | null;
  doneLoad: number | null;
}
export interface PlanTotals {
  planned: number;
  completed: number;
  skipped: number;
  missed: number;
  upcoming: number;
  completedPct: number | null;
  durationPct: number | null;
  loadPct: number | null;
}
export interface Calendar {
  from: string;
  to: string;
  today: string;
  planned: PlannedWorkout[];
  activities: ActivitySummary[];
  goals: Goal[];
}
export interface PlanOverview {
  today: string;
  plans: Plan[];
  plan: Plan | null;
  goal: Goal | null;
  totals: PlanTotals | null;
  weeks: PlanWeek[];
  workouts: PlannedWorkout[];
  goals: Goal[];
  projection: null | { unscoredWorkouts: number; days: Array<{ date: string; plannedStress: number | null; fitness: number; fatigue: number; form: number }> };
}

export const planApi = {
  calendar: (from: string, to: string) => request<Calendar>(`/api/plan/calendar?from=${from}&to=${to}`),
  overview: (planId?: string) => request<PlanOverview>(`/api/plan/overview${planId ? `?planId=${planId}` : ""}`),
  workout: (id: string) => request<PlannedWorkoutDetail>(`/api/plan/workouts/${id}`),
};
