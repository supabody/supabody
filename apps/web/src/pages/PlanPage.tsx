import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { SERIES, Stat, TrendChart } from "../charts.js";
import { dateLabel, distance, duration, hoursMinutes, sportName } from "../format.js";
import { useUnits } from "../hooks.js";
import { type Goal, planApi } from "../plan-api.js";
import { LoadError, Loading } from "./parts.js";
import { StatusBadge, goalText, totalsText } from "./plan-parts.js";

const WEEK_SERIES = [
  { key: "plannedLoad", label: "Planned load", color: SERIES[0], as: "bar" as const },
  { key: "doneLoad", label: "Done load", color: SERIES[2], as: "bar" as const },
];
const PROJECTION_SERIES = [
  { key: "fitness", label: "Fitness", color: SERIES[0], digits: 1 },
  { key: "fatigue", label: "Fatigue", color: SERIES[1], digits: 1 },
  { key: "form", label: "Form", color: SERIES[2], digits: 1 },
];

function GoalList({ goals }: { goals: Goal[] }) {
  const units = useUnits();
  return (
    <section className="card">
      <h2>Goals</h2>
      {goals.length === 0 ? (
        <p className="hint">No goals yet. Tell your assistant what you are training for, for example “my goal is the city marathon on 12 April”.</p>
      ) : (
        <ul>
          {goals.map((goal) => (
            <li key={goal.id}>
              <strong>{goal.name}</strong>
              {goal.date && ` · ${dateLabel(goal.date)}`}
              <div className="hint small">
                {[goalText(goal), goal.sport ? sportName(goal.sport) : null, goal.distanceM ? distance(goal.distanceM, units, goal.sport ?? undefined) : null, goal.targetTimeS ? `target ${duration(goal.targetTimeS)}` : null].filter(Boolean).join(" · ")}
              </div>
              {goal.description && <div className="small">{goal.description}</div>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function PlanPage() {
  const units = useUnits();
  const [planId, setPlanId] = useState<string | undefined>(undefined);
  const overview = useQuery({ queryKey: ["plan", "overview", planId], queryFn: () => planApi.overview(planId), placeholderData: keepPreviousData });

  if (overview.isPending) return <Loading />;
  if (overview.isError) return <LoadError what="your plan" />;
  const { plan, plans, goal, totals, weeks, workouts, goals, projection, today } = overview.data;

  if (!plan || !totals) {
    return (
      <>
        <h1>Plan</h1>
        <section className="card empty">
          <h2>No training plan yet</h2>
          <p>Your assistant builds the plan with you. Ask it, for example, “plan my next four weeks towards my race”. Planned workouts then show here and on the <Link to="/calendar">calendar</Link>.</p>
          <p className="hint">Nothing can be typed in here by hand: changes are made through your assistant, so there is one record of who changed what.</p>
        </section>
        <GoalList goals={goals} />
      </>
    );
  }

  const thisWeek = weeks.findLast((week) => week.weekStart <= today);
  return (
    <>
      <h1>{plan.name}</h1>
      <p className="hint">
        {dateLabel(plan.startDate)} to {dateLabel(plan.endDate)}
        {goal && ` · for ${goal.name}${goal.date ? ` (${goalText(goal).toLowerCase()})` : ""}`}
      </p>
      {plans.length > 1 && (
        <p className="row small" aria-label="Plans">
          {plans.map((other) =>
            other.id === plan.id ? (
              <strong key={other.id}>{other.name}</strong>
            ) : (
              <button key={other.id} className="link" onClick={() => setPlanId(other.id)}>
                {other.name}
              </button>
            ),
          )}
        </p>
      )}
      {plan.notes && <p>{plan.notes}</p>}

      <section className="stats">
        <Stat label="Workouts done" value={`${totals.completed} of ${totals.completed + totals.skipped + totals.missed}`} note={totals.completedPct === null ? "none due yet" : `${totals.completedPct}% of those due`} />
        <Stat label="Time against plan" value={totals.durationPct === null ? "–" : `${totals.durationPct}%`} note="done time as a share of planned" />
        <Stat label="Load against plan" value={totals.loadPct === null ? "–" : `${totals.loadPct}%`} note="done load as a share of planned" />
        <Stat label="Still to come" value={String(totals.upcoming)} note="planned and not yet done" />
      </section>

      <section className="card">
        {weeks.some((week) => (week.plannedLoad ?? 0) > 0 || (week.doneLoad ?? 0) > 0) && (
          <TrendChart title="Load per week" subtitle="training stress, planned and done" data={weeks as never} xKey="weekStart" xFormat={(date) => dateLabel(String(date), "short")} series={WEEK_SERIES} />
        )}
        <h2>Weeks</h2>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Week of</th>
                <th className="num">Done</th>
                <th className="num">Time planned</th>
                <th className="num">Time done</th>
                <th className="num wide-only">Load planned</th>
                <th className="num wide-only">Load done</th>
              </tr>
            </thead>
            <tbody>
              {weeks.map((week) => (
                <tr key={week.weekStart}>
                  <td className="nowrap">
                    {dateLabel(week.weekStart, "short")}
                    {thisWeek === week && <span className="hint small"> · this week</span>}
                  </td>
                  <td className="num">
                    {week.completed} of {week.workouts}
                  </td>
                  <td className="num">{week.plannedDurationS === null ? "–" : hoursMinutes(week.plannedDurationS)}</td>
                  <td className="num">{hoursMinutes(week.doneDurationS)}</td>
                  <td className="num wide-only">{week.plannedLoad ?? "–"}</td>
                  <td className="num wide-only">{week.doneLoad ?? "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {projection && projection.days.length > 1 && (
        <section className="card">
          <TrendChart
            title="Training load if you follow the plan"
            subtitle={`${dateLabel(projection.days[0]!.date, "short")} to ${dateLabel(projection.days.at(-1)!.date, "short")}`}
            data={projection.days as never}
            xKey="date"
            xFormat={(date) => dateLabel(String(date), "short")}
            series={PROJECTION_SERIES}
            zeroLine
          >
            <p className="hint small">
              An estimate from the planned load of each workout, not a promise.
              {projection.unscoredWorkouts > 0 && ` ${projection.unscoredWorkouts} planned ${projection.unscoredWorkouts === 1 ? "workout has" : "workouts have"} no planned load and count as zero here.`}
            </p>
          </TrendChart>
        </section>
      )}

      <section className="card">
        <h2>Workouts</h2>
        {workouts.length === 0 ? (
          <p className="hint">This plan has no workouts yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Workout</th>
                  <th>Status</th>
                  <th className="wide-only">Planned</th>
                  <th className="wide-only">Done</th>
                </tr>
              </thead>
              <tbody>
                {workouts.map((workout) => (
                  <tr key={workout.id}>
                    <td className="nowrap">{dateLabel(workout.date, "short")}</td>
                    <td>
                      <Link to="/plan/workouts/$id" params={{ id: workout.id }}>
                        {workout.name}
                      </Link>
                      <div className="hint small">{sportName(workout.sport)}</div>
                    </td>
                    <td>
                      <StatusBadge status={workout.status} />
                    </td>
                    <td className="wide-only">{totalsText(workout.planned, units, workout.sport) || "–"}</td>
                    <td className="wide-only">{workout.completed ? totalsText(workout.completed, units, workout.sport) : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <GoalList goals={goals} />
    </>
  );
}
