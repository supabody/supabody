import { PACE_SPORTS, type Sport } from "@dynadash/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { type SportBestEfforts, type ZonePeriod, api } from "../api.js";
import { type CurvePoint, CurveChart, ZoneStackChart } from "../charts-training.js";
import { type Units, dateLabel, duration, hoursMinutes, speedOrPace, sportName } from "../format.js";
import { LABELS } from "../labels.js";
import { addDays, useUnits } from "../hooks.js";
import { LoadError, Loading } from "./parts.js";

const PERIODS = [
  { id: "90d", label: "Last 90 days", days: 90, bucket: "week" },
  { id: "1y", label: "Last 12 months", days: 365, bucket: "month" },
  { id: "all", label: "All time", days: 3650, bucket: "month" },
] as const;
type PeriodId = (typeof PERIODS)[number]["id"];

const DISTANCE_NAMES: Record<number, string> = { 400: "400 m", 1000: "1 km", 1609.344: "1 mile", 5000: "5 km", 10000: "10 km", 21097.5: "Half marathon", 42195: "Marathon" };
const DISTANCE_TICKS: Record<number, string> = { ...DISTANCE_NAMES, 21097.5: "Half", 42195: "Mar." };

function durationName(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${seconds / 60} min`;
  return `${seconds / 3600} h`;
}

/** Seconds per kilometre, mile, 100 m or 100 yd: whatever speedOrPace shows for the sport. */
function paceSeconds(mps: number, units: Units, sport: string): number {
  const per = sport === "swimming" ? (units === "imperial" ? 91.44 : 100) : units === "imperial" ? 1609.344 : 1000;
  return per / mps;
}

function EffortTable({ head, rows }: { head: [string, string]; rows: Array<{ key: number; what: string; best: string; date: string; activityId: string }> }) {
  return (
    <details className="table-view">
      <summary>Show as a table, with the activity each best came from</summary>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>{head[0]}</th>
              <th className="num">{head[1]}</th>
              <th>Activity</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <td>{row.what}</td>
                <td className="num">{row.best}</td>
                <td>
                  <Link to="/activities/$id" params={{ id: row.activityId }}>
                    {dateLabel(row.date)}
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function SportCurves({ sport, units }: { sport: SportBestEfforts; units: Units }) {
  const name = sportName(sport.sport);
  const showPace = PACE_SPORTS.has(sport.sport as Sport) && sport.pace.length > 0;
  const power: CurvePoint[] = sport.power.map((effort) => ({ x: effort.durationS, y: effort.watts, xLabel: durationName(effort.durationS), yLabel: `${effort.watts} W`, note: dateLabel(effort.date) }));
  const pace: CurvePoint[] = sport.pace.map((effort) => ({
    x: effort.distanceM,
    y: paceSeconds(effort.speedMps, units, sport.sport),
    xLabel: DISTANCE_TICKS[effort.distanceM] ?? `${effort.distanceM} m`,
    yLabel: speedOrPace(effort.speedMps, units, sport.sport),
    note: `${duration(effort.timeS)} on ${dateLabel(effort.date)}`,
  }));
  if (power.length === 0 && !showPace) return null;
  return (
    <section className="card">
      <h2>{name}</h2>
      {power.length > 0 && (
        <CurveChart title={LABELS.bestPower.label} subtitle="best average power in watts, by how long it was held" points={power} yFormat={(watts) => String(Math.round(watts))} fromZero>
          <EffortTable head={["Duration", "Best average power"]} rows={sport.power.map((effort) => ({ key: effort.durationS, what: durationName(effort.durationS), best: `${effort.watts} W`, date: effort.date, activityId: effort.activityId }))} />
        </CurveChart>
      )}
      {showPace && (
        <CurveChart title={LABELS.bestTimes.label} subtitle={`best pace by distance (${speedOrPace(1, units, sport.sport).split(" ").at(-1)}), faster is higher`} points={pace} yFormat={(seconds) => duration(seconds)} reversed>
          <EffortTable
            head={["Distance", "Best time"]}
            rows={sport.pace.map((effort) => ({ key: effort.distanceM, what: DISTANCE_NAMES[effort.distanceM] ?? `${effort.distanceM} m`, best: `${duration(effort.timeS)} (${speedOrPace(effort.speedMps, units, sport.sport)})`, date: effort.date, activityId: effort.activityId }))}
          />
        </CurveChart>
      )}
      <p className="hint small">
        From {sport.activities} recorded {sport.activities === 1 ? "activity" : "activities"}. Bests are measured over clock time, so a stop counts as standing still.
      </p>
    </section>
  );
}

function ZoneTable({ periods, pick, label }: { periods: ZonePeriod[]; pick: (period: ZonePeriod) => number[] | null; label: (start: string) => string }) {
  const zones = Math.max(0, ...periods.map((period) => pick(period)?.length ?? 0));
  return (
    <details className="table-view">
      <summary>Show as a table</summary>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>From</th>
              {Array.from({ length: zones }, (_, index) => (
                <th key={index} className="num">
                  Zone {index + 1}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {periods.map((period) => (
              <tr key={period.start}>
                <td className="nowrap">{label(period.start)}</td>
                {Array.from({ length: zones }, (_, index) => {
                  const seconds = pick(period)?.[index];
                  return (
                    <td key={index} className="num">
                      {seconds === undefined ? "–" : duration(seconds)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Zones({ periods, bucket }: { periods: ZonePeriod[]; bucket: "week" | "month" }) {
  // Leading periods from before the first workout are not shown.
  const first = periods.findIndex((period) => period.activities > 0);
  const shown = first === -1 ? [] : periods.slice(first);
  const hasHr = shown.some((period) => period.hrZoneSeconds);
  const hasPower = shown.some((period) => period.powerZoneSeconds);
  const label = (start: string) => (bucket === "week" ? dateLabel(start, "short") : new Date(`${start}T12:00:00Z`).toLocaleDateString(undefined, { month: "short", year: "2-digit", timeZone: "UTC" }));
  const per = bucket === "week" ? "per week (weeks start on Monday)" : "per month";
  return (
    <section id="zones" data-progress-section="Zones" className="card" aria-label="Time in zones">
      <h2>Time in zones</h2>
      {!hasHr && !hasPower ? (
        <p className="hint">No zone times yet. Zones need a recorded heart rate or power and your thresholds. Ask your assistant to set your threshold heart rate or FTP; earlier workouts are then included too.</p>
      ) : (
        <>
          {hasHr && (
            <ZoneStackChart title="Heart-rate zones" subtitle={`hours in each zone ${per}`} rows={shown.map((period) => ({ start: period.start, seconds: period.hrZoneSeconds }))} label={label} format={hoursMinutes}>
              <ZoneTable periods={shown} pick={(period) => period.hrZoneSeconds} label={label} />
            </ZoneStackChart>
          )}
          {hasPower && (
            <ZoneStackChart title="Power zones" subtitle={`hours in each zone ${per}`} rows={shown.map((period) => ({ start: period.start, seconds: period.powerZoneSeconds }))} label={label} format={hoursMinutes}>
              <ZoneTable periods={shown} pick={(period) => period.powerZoneSeconds} label={label} />
            </ZoneStackChart>
          )}
          <p className="hint small">Zone 1 is the easiest. Zones come from the thresholds that applied on the day of each workout.</p>
        </>
      )}
    </section>
  );
}

/**
 * Progress → Personal bests and Time in zones, for one chosen period. Nothing at all for
 * someone who has never recorded a workout with streams or zones.
 */
export function TrainingSections() {
  const units = useUnits();
  const [periodId, setPeriodId] = useState<PeriodId>("90d");
  const period = PERIODS.find((candidate) => candidate.id === periodId)!;
  // The browser's date only picks the start of the range; the server ends it on the user's own today.
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const from = addDays(today, -period.days + 1);
  const efforts = useQuery({ queryKey: ["best-efforts", from], queryFn: () => api.bestEfforts({ from }) });
  const zones = useQuery({ queryKey: ["zones", period.bucket, from], queryFn: () => api.zones({ bucket: period.bucket, from }) });
  // Whether there is anything ever: decides between hiding both sections and showing an empty period.
  const ever = useQuery({ queryKey: ["zones", "month", "ever"], queryFn: () => api.zones({ bucket: "month", from: addDays(today, -3649) }) });

  const header = (
    <>
      <h2>Personal bests</h2>
      <div className="filters">
        <label>
          Period
          <select value={periodId} onChange={(event) => setPeriodId(event.target.value as PeriodId)}>
            {PERIODS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
    </>
  );
  if (ever.data && !ever.data.periods.some((entry) => entry.activities > 0)) return null;
  if (efforts.isPending || zones.isPending) {
    return (
      <>
        {header}
        <Loading />
      </>
    );
  }
  if (efforts.isError || zones.isError) {
    return (
      <>
        {header}
        <LoadError what="your training data" />
      </>
    );
  }
  const sports = efforts.data.sports.filter((sport) => sport.power.length > 0 || (PACE_SPORTS.has(sport.sport as Sport) && sport.pace.length > 0));
  return (
    <section id="bests" data-progress-section="Bests" aria-label="Personal bests">
      {header}
      <p className="hint">
        Best efforts and time in zones from {dateLabel(efforts.data.from, "short")} to {dateLabel(efforts.data.to, "short")}.
      </p>
      {sports.length === 0 ? (
        <section className="card">
          <h2>Best efforts</h2>
          <p className="hint">No best efforts in this period. They are worked out from workouts recorded with power, distance or speed.</p>
        </section>
      ) : (
        sports.map((sport) => <SportCurves key={sport.sport} sport={sport} units={units} />)
      )}
      <Zones periods={zones.data.periods} bucket={zones.data.bucket} />
    </section>
  );
}
