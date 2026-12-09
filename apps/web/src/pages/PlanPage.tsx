import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { SERIES, Stat, TrendChart } from "../charts.js";
import { type Units, dateLabel, distance, duration, elevation, hoursMinutes, sportName } from "../format.js";
import { LABELS } from "../labels.js";
import { useUnits } from "../hooks.js";
import { type Goal, planApi } from "../plan-api.js";
import { PlanCalendar } from "./CalendarPage.js";
import { LoadError, Loading } from "./parts.js";
import { goalText } from "./plan-parts.js";

const WEEK_SERIES = [
  { key: "plannedLoad", label: "Planned load", color: SERIES[0], as: "bar" as const },
  { key: "doneLoad", label: "Done load", color: SERIES[2], as: "bar" as const },
];
const PROJECTION_SERIES = [
  { key: "fitness", label: LABELS.fitness.label, color: SERIES[0], digits: 1 },
  { key: "fatigue", label: LABELS.fatigue.label, color: SERIES[1], digits: 1 },
  { key: "form", label: LABELS.form.label, color: SERIES[2], digits: 1 },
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
                {[goalText(goal), goal.sport ? sportName(goal.sport) : null, goal.distanceM ? distance(goal.distanceM, units, goal.sport ?? undefined) : null, goal.targetTimeS ? `target ${duration(goal.targetTimeS)}` : null, courseText(goal.course, units)].filter(Boolean).join(" · ")}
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
  const [planId, setPlanId] = useState<string | undefined>(undefined);
  const overview = useQuery({ queryKey: ["plan", "overview", planId], queryFn: () => planApi.overview(planId), placeholderData: keepPreviousData });

  if (overview.isPending) return <Loading />;
  if (overview.isError) return <LoadError what="your plan" />;
  const { plan, plans, goal, totals, weeks, goals, projection, today } = overview.data;

  if (!plan || !totals) {
    return (
      <>
        <h1>Plan</h1>
        <section className="card empty">
          <h2>No training plan yet</h2>
          <p>Your assistant builds the plan with you. Ask it, for example, “plan my next four weeks towards my race”. Planned workouts then show on the calendar below.</p>
          <p className="hint">
            Runs, rides and other endurance workouts are changed through your assistant, so there is one record of who changed what. Strength workouts you can also set up, change, skip and move here: <Link to="/plan/new">plan a strength workout</Link>.
          </p>
        </section>
        <PlanCalendar />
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
      <p className="hint">
        Your assistant writes the plan; ask it to add, move or skip a workout. Strength workouts you can also change, skip and move yourself, or <Link to="/plan/new">plan one here</Link>.
      </p>

      <PlanCalendar />

      <section className="stats">
        <Stat label="Workouts done" value={`${totals.completed} of ${totals.completed + totals.skipped + totals.missed}`} note={totals.completedPct === null ? "none due yet" : `${totals.completedPct}% of those due`} />
        <Stat label="Time against plan" value={totals.durationPct === null ? "–" : `${totals.durationPct}%`} note="done time as a share of planned" />
        <Stat label="Load against plan" value={totals.loadPct === null ? "–" : `${totals.loadPct}%`} note="done load as a share of planned" />
        <Stat label="Still to come" value={String(totals.upcoming)} note="planned and not yet done" />
      </section>

      <section className="card">
        {weeks.some((week) => (week.plannedLoad ?? 0) > 0 || (week.doneLoad ?? 0) > 0) && (
          <TrendChart title="Load per week" subtitle="training load, planned and done" data={weeks as never} xKey="weekStart" xFormat={(date) => dateLabel(String(date), "short")} series={WEEK_SERIES} />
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
        <details className="card">
          <summary>Where this plan takes you</summary>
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
        </details>
      )}

      <GoalList goals={goals} />
    </>
  );
}

/** "Hilly trail, 850 m climb": the course of an event in a few words. */
function courseText(course: Goal["course"], units: Units): string | null {
  if (!course) return null;
  const words = [course.profile, course.surface].filter(Boolean).join(" ");
  const climb = course.elevationGainM !== null ? `${elevation(course.elevationGainM, units)} climb` : null;
  const text = [words, climb].filter(Boolean).join(", ");
  return text ? text[0]!.toUpperCase() + text.slice(1) : null;
}
