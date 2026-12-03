import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../api.js";
import { SERIES, Stat, TrendChart } from "../charts.js";
import { dateLabel, distance, hoursMinutes, sportName } from "../format.js";
import { addDays, useUnits } from "../hooks.js";
import { FirstSteps } from "./FirstSteps.js";
import { ActivityTable, GetStarted, LoadError, Loading } from "./parts.js";

const LOAD_SERIES = [
  { key: "fitness", label: "Fitness", color: SERIES[0], digits: 1 },
  { key: "fatigue", label: "Fatigue", color: SERIES[1], digits: 1 },
  { key: "form", label: "Form", color: SERIES[2], digits: 1 },
];

export function DashboardPage() {
  const units = useUnits();
  const load = useQuery({ queryKey: ["training-load"], queryFn: () => api.trainingLoad() });
  const to = load.data?.to;
  const week = useQuery({ queryKey: ["training-load", "week", to], queryFn: () => api.trainingLoad({ from: addDays(to!, -6), to: to! }), enabled: Boolean(to) });
  const recent = useQuery({ queryKey: ["activities", "recent"], queryFn: () => api.activities({ limit: 5, offset: 0 }) });

  if (load.isPending || recent.isPending) return <Loading />;
  if (load.isError || recent.isError) return <LoadError what="your dashboard" />;
  if (recent.data.total === 0) return <FirstSteps title="Welcome to Dynadash" fallback={<GetStarted title="Welcome to Dynadash" />} />;

  const days = load.data.days;
  const latest = days.at(-1);
  const sports = [...(week.data?.bySport ?? [])].sort((a, b) => b.movingTimeS - a.movingTimeS);
  const totals = sports.reduce((sum, sport) => ({ count: sum.count + sport.count, time: sum.time + sport.movingTimeS, distance: sum.distance + sport.distanceM }), { count: 0, time: 0, distance: 0 });

  return (
    <>
      <h1>Overview</h1>
      <FirstSteps title="Finish setting up" hasData />
      <section className="stats">
        <Stat label="Fitness" value={latest ? latest.fitness.toFixed(0) : "–"} note="42-day training load" />
        <Stat label="Fatigue" value={latest ? latest.fatigue.toFixed(0) : "–"} note="7-day training load" />
        <Stat label="Form" value={latest ? `${latest.form > 0 ? "+" : ""}${latest.form.toFixed(0)}` : "–"} note="fitness minus fatigue" />
        <Stat label="Last 7 days" value={hoursMinutes(totals.time)} note={`${totals.count} ${totals.count === 1 ? "activity" : "activities"}, ${distance(totals.distance, units)}`} />
      </section>

      <section className="card">
        {days.some((day) => day.fitness > 0 || day.trainingStress > 0) ? (
          <TrendChart
            title="Training load"
            subtitle={`${dateLabel(days[0]!.date, "short")} to ${dateLabel(load.data.to, "short")}, training stress per day`}
            data={days as never}
            xKey="date"
            xFormat={(date) => dateLabel(String(date), "short")}
            series={LOAD_SERIES}
            height={260}
            zeroLine
          >
            <p className="hint small">Fitness and fatigue are running averages of daily training stress (42 and 7 days). Form is fitness minus fatigue: below zero means you are carrying fatigue.</p>
          </TrendChart>
        ) : (
          <>
            <h2>Training load</h2>
            <p className="hint">
              No training load yet. A workout is scored when it has power and you have an FTP, or heart rate and you have a threshold heart rate. Ask your assistant to set your thresholds; earlier workouts are then scored too.
            </p>
          </>
        )}
      </section>

      <section className="card">
        <h2>Last 7 days by sport</h2>
        {sports.length === 0 ? (
          <p className="hint">No activities in the last 7 days.</p>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Sport</th>
                  <th className="num">Activities</th>
                  <th className="num">Time</th>
                  <th className="num">Distance</th>
                  <th className="num">Training stress</th>
                </tr>
              </thead>
              <tbody>
                {sports.map((sport) => (
                  <tr key={sport.sport}>
                    <td>{sportName(sport.sport)}</td>
                    <td className="num">{sport.count}</td>
                    <td className="num">{hoursMinutes(sport.movingTimeS)}</td>
                    <td className="num">{distance(sport.distanceM, units, sport.sport)}</td>
                    <td className="num">{Math.round(sport.trainingStress)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <h2>Recent activities</h2>
        <ActivityTable activities={recent.data.activities} units={units} />
        <p>
          <Link to="/activities">{recent.data.total === 1 ? "See it in the activity list" : `All ${recent.data.total} activities`}</Link>
        </p>
      </section>
    </>
  );
}
