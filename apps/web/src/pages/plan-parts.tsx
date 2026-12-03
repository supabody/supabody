import { type StepTarget, type WorkoutBlock, type WorkoutStep, type WorkoutThresholds, flattenBlocks, stepSeconds, targetIntensity } from "@dynadash/shared";
import { type Units, distance, duration, hoursMinutes } from "../format.js";
import { addDays } from "../hooks.js";
import type { Goal, PlannedTotals, PlannedWorkout } from "../plan-api.js";
import "../plan.css";

export const mondayOf = (date: string) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

const STATUS: Record<PlannedWorkout["status"], string> = { planned: "Planned", completed: "Done", skipped: "Skipped", missed: "Missed" };

export function StatusBadge({ status }: { status: PlannedWorkout["status"] }) {
  return <span className={`badge plan-${status}`}>{STATUS[status]}</span>;
}

/** "1 h 00 min · 40 km · load 55", leaving out what is not known. */
export function totalsText(totals: PlannedTotals, units: Units, sport: string): string {
  return [totals.durationS === null ? null : hoursMinutes(totals.durationS), totals.distanceM === null ? null : distance(totals.distanceM, units, sport), totals.load === null ? null : `load ${Math.round(totals.load)}`]
    .filter(Boolean)
    .join(" · ");
}

/** Done as a share of planned, by time when both are known, else by load or distance. */
export function complianceText(workout: PlannedWorkout): string | null {
  const c = workout.compliance;
  if (!c) return null;
  if (c.durationPct !== null) return `${c.durationPct}% of planned time`;
  if (c.loadPct !== null) return `${c.loadPct}% of planned load`;
  if (c.distancePct !== null) return `${c.distancePct}% of planned distance`;
  return null;
}

export function goalText(goal: Goal): string {
  return [goal.priority ? `${goal.priority} goal` : "Goal", goal.daysAway === null ? null : goal.daysAway === 0 ? "today" : goal.daysAway > 0 ? `in ${goal.daysAway} days` : `${-goal.daysAway} days ago`].filter(Boolean).join(", ");
}

const METRIC: Record<StepTarget["metric"], string> = { power: "Power", heart_rate: "Heart rate", pace: "Pace", cadence: "Cadence", rpe: "Effort" };

export function targetText(target: StepTarget): string {
  const span = (low: number, high: number | undefined, format: (value: number) => string) => (high === undefined || high === low ? format(low) : `${format(low)}–${format(high)}`);
  const plain = (value: number) => String(Math.round(value * 10) / 10);
  if (target.unit === "zone") return `${METRIC[target.metric]} zone ${span(target.low, target.high, plain)}`;
  if (target.unit === "percent_threshold") return `${METRIC[target.metric]} ${span(target.low, target.high, plain)}% of threshold`;
  if (target.metric === "power") return `${span(target.low, target.high, plain)} W`;
  if (target.metric === "heart_rate") return `${span(target.low, target.high, plain)} bpm`;
  if (target.metric === "cadence") return `${span(target.low, target.high, plain)} rpm`;
  if (target.metric === "rpe") return `Effort ${span(target.low, target.high, plain)} of 10`;
  // Pace is stored as speed; the faster end is the higher speed.
  return `${span(target.high ?? target.low, target.high === undefined ? undefined : target.low, (mps) => duration(1000 / mps))} /km`;
}

export function stepLength(step: WorkoutStep, units: Units, sport: string): string {
  if (step.endType === "time") return duration(step.endValue);
  if (step.endType === "distance") return distance(step.endValue, units, sport);
  if (step.endType === "reps") return `${step.endValue} reps`;
  const about = step.estimatedSeconds ? `, about ${duration(step.estimatedSeconds)}` : "";
  return step.endType === "lap_button" ? `Until lap button${about}` : `Open${about}`;
}

const DEFAULT_LEVEL: Record<NonNullable<WorkoutStep["intensity"]>, number> = { warmup: 0.6, active: 0.85, recovery: 0.5, rest: 0.35, cooldown: 0.55 };

/**
 * The workout as blocks over time: width is the step's length, height its
 * intensity relative to threshold. Steps without a usable target get a typical
 * height for their kind and a lighter fill.
 */
export function IntensityProfile({ blocks, thresholds }: { blocks: WorkoutBlock[]; thresholds: WorkoutThresholds }) {
  const steps = flattenBlocks(blocks).map((step) => {
    const main = step.targets?.find((target) => target.metric !== "cadence");
    const level = main ? targetIntensity(main, thresholds) : null;
    const zone = main?.unit === "zone" ? 0.4 + 0.15 * main.low : null;
    return { step, seconds: stepSeconds(step, thresholds) ?? 300, level: level ?? zone ?? DEFAULT_LEVEL[step.intensity ?? "active"], known: level !== null || zone !== null };
  });
  const total = steps.reduce((sum, item) => sum + item.seconds, 0);
  const top = Math.max(1.2, ...steps.map((item) => item.level + 0.1));
  const W = 600;
  const H = 140;
  let x = 0;
  return (
    <figure className="chart">
      <figcaption>
        <strong>Intensity</strong>
        <span className="hint"> each block is one step: width is its length, height its intensity. The line is threshold.</span>
      </figcaption>
      <svg className="profile" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Intensity profile of ${steps.length} steps over ${duration(total)}`}>
        {steps.map((item, index) => {
          const width = (item.seconds / total) * W;
          const height = (Math.min(item.level, top) / top) * H;
          const rect = <rect key={index} x={x + 0.5} y={H - height} width={Math.max(width - 1, 0.5)} height={height} rx={2} className={item.known ? (item.level >= 0.95 ? "hard" : item.level >= 0.75 ? "steady" : "easy") : "unknown"} />;
          x += width;
          return rect;
        })}
        <line x1={0} x2={W} y1={H - H / top} y2={H - H / top} className="threshold" />
      </svg>
      <div className="profile-axis hint small">
        <span>0:00</span>
        <span>{duration(total)}</span>
      </div>
    </figure>
  );
}
