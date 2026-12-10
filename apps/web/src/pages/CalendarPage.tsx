import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { dateLabel, distance, hoursMinutes, sportName } from "../format.js";
import { addDays, useUnits } from "../hooks.js";
import { planApi } from "../plan-api.js";
import { LoadError, Loading } from "./parts.js";
import { useDayDrag } from "./train/day-drag.js";
import { complianceText, goalText, mondayOf, totalsText } from "./plan-parts.js";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const STATUS_WORD = { planned: "Planned", completed: "Done", skipped: "Skipped", missed: "Missed" } as const;

/** Today on the device's own clock; the server's answer says what "today" is for the profile's time zone. */
function deviceToday(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}
const monthStart = (date: string) => `${date.slice(0, 8)}01`;
function shiftMonth(date: string, by: number): string {
  const d = new Date(`${monthStart(date)}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + by);
  return d.toISOString().slice(0, 10);
}

/** The month or week grid of planned workouts, what was done and goals: the main view of the Plan page. */
export function PlanCalendar() {
  const units = useUnits();
  const [view, setView] = useState<"month" | "week">("month");
  const [anchor, setAnchor] = useState(deviceToday);

  const from = view === "month" ? mondayOf(monthStart(anchor)) : mondayOf(anchor);
  const to = view === "month" ? addDays(mondayOf(addDays(shiftMonth(anchor, 1), -1)), 6) : addDays(from, 6);
  const calendar = useQuery({ queryKey: ["plan", "calendar", from, to], queryFn: () => planApi.calendar(from, to), placeholderData: keepPreviousData });
  const serverToday = calendar.data?.today ?? deviceToday();
  const drag = useDayDrag((date) => date >= serverToday);

  if (calendar.isPending) return <Loading />;
  if (calendar.isError) return <LoadError what="your calendar" />;
  const { planned, activities, goals, today } = calendar.data;

  const matched = new Set(planned.flatMap((workout) => (workout.completed ? [workout.completed.activityId] : [])));
  const days: string[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) days.push(date);
  const title =
    view === "month"
      ? new Date(`${monthStart(anchor)}T12:00:00Z`).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" })
      : `${dateLabel(from, "short")} to ${dateLabel(to, "short")}`;
  const step = (by: number) => setAnchor(view === "month" ? shiftMonth(anchor, by) : addDays(anchor, by * 7));
  const nothing = planned.length === 0 && activities.length === 0 && goals.length === 0;

  return (
    <section aria-label="Calendar">
      <div className="cal-bar">
        <h2 aria-live="polite">{title}</h2>
        <div className="seg" role="group" aria-label="View">
          <button aria-pressed={view === "month"} onClick={() => setView("month")}>
            Month
          </button>
          <button aria-pressed={view === "week"} onClick={() => setView("week")}>
            Week
          </button>
        </div>
        <button className="secondary" onClick={() => step(-1)} aria-label={view === "month" ? "Previous month" : "Previous week"}>
          ‹
        </button>
        <button className="secondary" onClick={() => setAnchor(today)}>
          Today
        </button>
        <button className="secondary" onClick={() => step(1)} aria-label={view === "month" ? "Next month" : "Next week"}>
          ›
        </button>
      </div>

      {nothing && <p className="notice">Nothing planned or recorded in this {view}.</p>}
      <div className={`cal-grid ${view === "week" ? "rows" : "month"}`} data-testid="calendar">
        {WEEKDAYS.map((name) => (
          <div key={name} className="cal-head">
            {name}
          </div>
        ))}
        {days.map((date) => {
          const dayGoals = goals.filter((goal) => goal.date === date);
          const dayPlanned = planned.filter((workout) => workout.date === date);
          const dayExtra = activities.filter((activity) => activity.localDate === date && !matched.has(activity.id));
          const blank = dayGoals.length + dayPlanned.length + dayExtra.length === 0;
          const outside = view === "month" && date.slice(0, 7) !== anchor.slice(0, 7);
          return (
            <section
              key={date}
              className={`cal-day${date === today ? " today" : ""}${blank ? " blank" : ""}${outside ? " outside" : ""}${drag.over === date && drag.dragging?.date !== date ? " drop-over" : ""}`}
              aria-label={dateLabel(date)}
              {...(date >= today ? drag.target(date) : {})}
            >
              <div className="cal-date">
                <span className="weekday">{WEEKDAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]} </span>
                {dateLabel(date, "short")}
                {date === today && " · today"}
              </div>
              {dayGoals.map((goal) => (
                <Link key={goal.id} to="/plan" className="cal-item goal">
                  <strong>{goal.name}</strong>
                  <span className="hint">{goalText(goal)}</span>
                </Link>
              ))}
              {dayPlanned.map((workout) => (
                <Link
                  key={workout.id}
                  to="/plan/workouts/$id"
                  params={{ id: workout.id }}
                  className={`cal-item ${workout.status}${drag.dragging?.id === workout.id ? " dragging" : ""}`}
                  {...(workout.subSport === "strength_training" && workout.status === "planned" && date >= today ? { ...drag.handle({ id: workout.id, version: workout.version, date, name: workout.name }), title: "Drag to another day to move it" } : {})}
                >
                  <strong>{workout.name}</strong>
                  <span className="hint">
                    {workout.timeOfDay ? `${workout.timeOfDay} · ` : ""}
                    {sportName(workout.sport)} · {STATUS_WORD[workout.status]}
                    {workout.completed && workout.completed.date !== workout.date ? ` on ${dateLabel(workout.completed.date, "short")}` : ""}
                  </span>
                  <span className="hint">{workout.status === "completed" ? (complianceText(workout) ?? totalsText(workout.completed!, units, workout.sport)) : totalsText(workout.planned, units, workout.sport)}</span>
                </Link>
              ))}
              {dayExtra.map((activity) => (
                <Link key={activity.id} to="/activities/$id" params={{ id: activity.id }} className="cal-item unplanned">
                  <strong>{activity.name ?? sportName(activity.sport, activity.subSport)}</strong>
                  <span className="hint">Not planned · {[hoursMinutes(activity.movingTimeS ?? activity.elapsedTimeS), activity.distanceM ? distance(activity.distanceM, units, activity.sport) : null].filter(Boolean).join(" · ")}</span>
                </Link>
              ))}
            </section>
          );
        })}
      </div>
      {drag.status && (
        <p className="hint" role={drag.error ? "alert" : "status"}>
          {drag.status}
        </p>
      )}
      {drag.ghost}
      <p className="hint small">Strength workouts still to come can be dragged to another day.</p>
      <ul className="cal-key" aria-label="Key">
        <li>
          <span className="cal-item planned" /> Planned
        </li>
        <li>
          <span className="cal-item completed" /> Planned and done
        </li>
        <li>
          <span className="cal-item missed" /> Missed
        </li>
        <li>
          <span className="cal-item unplanned" /> Done, not planned
        </li>
        <li>
          <span className="cal-item goal" /> Goal
        </li>
      </ul>
    </section>
  );
}
