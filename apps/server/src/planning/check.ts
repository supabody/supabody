import type { WorkoutBlock, WorkoutThresholds } from "@supabody/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { workoutTemplates } from "../db/schema/index.js";
import { addDays } from "../ingest/time.js";
import { mondayOf } from "../metrics/plan-targets.js";
import { typicalSpeed } from "../metrics/running-base.js";
import { listRuns } from "../read/running.js";
import { readAvailability } from "./availability.js";
import { type CheckedWorkout, type GuardrailResult, checkPlan, hardSeconds, isHard } from "./guardrails.js";
import { loadAtStartOf } from "./projection.js";
import { listGoals, listPlanned, readBlocks, resolveTotals, thresholdLookup } from "./store.js";

/** A workout not yet written: the shape plan_workouts takes. */
export interface DraftWorkout {
  date: string;
  name?: string | undefined;
  sport?: string | undefined;
  templateId?: string | undefined;
  blocks?: WorkoutBlock[] | undefined;
  durationS?: number | undefined;
  distanceM?: number | undefined;
  load?: number | undefined;
}

export interface CheckOptions {
  /** Workouts to check as if written. */
  drafts?: DraftWorkout[];
  /** As plan_workouts' replaceDays: drafts replace what is still planned on their dates. */
  replaceDays?: boolean;
  /** The weeks to check; default the weeks the drafts fall in. */
  from?: string;
  to?: string;
}

export type PlanCheck = GuardrailResult & { from: string; to: string; estimatedDistances: boolean };

function toChecked(
  workout: { date: string; name: string; sport: string; blocks: WorkoutBlock[] | null; durationS: number | null; distanceM: number | null; load: number | null },
  thresholds: WorkoutThresholds,
  speed: number | null,
): CheckedWorkout {
  const hardS = workout.blocks?.length ? hardSeconds(workout.blocks, thresholds) : null;
  const estimate = workout.sport === "running" && workout.distanceM === null && workout.durationS && speed ? Math.round(workout.durationS * speed) : null;
  const checked = {
    date: workout.date,
    name: workout.name,
    sport: workout.sport,
    distanceM: workout.distanceM ?? estimate,
    distanceEstimated: estimate !== null,
    durationS: workout.durationS,
    load: workout.load,
    hardS,
  };
  return { ...checked, hard: isHard(checked) };
}

/**
 * Checks the planned workouts still to do in a range of weeks, optionally with
 * drafts added, against the guardrails in guardrails.ts.
 */
export async function checkPlanned(db: Db, userId: string, today: string, options: CheckOptions): Promise<PlanCheck> {
  const drafts = (options.drafts ?? []).filter((draft) => draft.date >= today);
  const draftDates = drafts.map((draft) => draft.date).sort();
  const from = options.from ?? (draftDates[0] ? mondayOf(draftDates[0]) : today);
  const to = options.to ?? (draftDates.at(-1) ? addDays(mondayOf(draftDates.at(-1)!), 6) : addDays(today, 27));
  const start = from > today ? from : today;
  const thresholdsOn = await thresholdLookup(db, userId);
  const history = await listRuns(db, userId, addDays(start, -42), today);
  const speed = typicalSpeed(history.filter((run) => run.date >= addDays(today, -89)));

  // Everything still planned from today, so that fitness is projected from the real starting point.
  const replaced = new Set(options.replaceDays ? draftDates : []);
  const upcoming = (await listPlanned(db, userId, { from: today, to }, { withSteps: true })).filter((item) => item.status === "planned" && !replaced.has(item.date));
  const existing = upcoming.map((item) =>
    toChecked({ date: item.date, name: item.name, sport: item.sport, blocks: (item.blocks as WorkoutBlock[] | null | undefined) ?? null, ...item.planned }, thresholdsOn(item.date), speed),
  );

  const templateIds = [...new Set(drafts.flatMap((draft) => (draft.templateId ? [draft.templateId] : [])))];
  const templates = templateIds.length ? await db.select().from(workoutTemplates).where(and(eq(workoutTemplates.userId, userId), inArray(workoutTemplates.id, templateIds))) : [];
  const templateBlocks = await readBlocks(db, templates.map((template) => template.id));
  const fromDrafts = drafts.map((draft) => {
    const template = templates.find((candidate) => candidate.id === draft.templateId) ?? null;
    const blocks = draft.blocks ?? (template ? (templateBlocks.get(template.id) ?? null) : null);
    const thresholds = thresholdsOn(draft.date);
    const totals = resolveTotals({ plannedDurationS: draft.durationS ?? null, plannedDistanceM: draft.distanceM ?? null, plannedLoad: draft.load ?? null }, draft.blocks ? null : template, blocks, thresholds);
    return toChecked(
      { date: draft.date, name: draft.name ?? template?.name ?? draft.sport ?? "Workout", sport: draft.sport ?? template?.sport ?? "generic", blocks, ...totals },
      thresholds,
      speed,
    );
  });

  const all = [...existing, ...fromDrafts];
  const inRange = all.filter((workout) => workout.date >= start && workout.date <= to);
  // Planned load before the range still moves fitness; it is counted without being checked.
  const otherStress = new Map<string, number>();
  for (const workout of all) if (workout.date < start && workout.load !== null) otherStress.set(workout.date, (otherStress.get(workout.date) ?? 0) + workout.load);
  const fitness = await loadAtStartOf(db, userId, today);
  const races = (await listGoals(db, userId, today)).filter((goal) => goal.date && goal.date >= start && goal.date <= addDays(to, 21));
  const result = checkPlan({
    today,
    workouts: inRange,
    history,
    availability: await readAvailability(db, userId),
    races: races.map((goal) => ({ date: goal.date!, name: goal.name, priority: goal.priority, sport: goal.sport, distanceM: goal.distanceM })),
    start: { date: today, ...fitness },
    doneStress: otherStress,
  });
  return { from: start, to, ...result, estimatedDistances: inRange.some((workout) => workout.distanceEstimated) };
}
