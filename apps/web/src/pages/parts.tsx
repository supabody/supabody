import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import type { ActivitySummary } from "../api.js";
import { type Units, dateLabel, distance, duration, sportName, whole } from "../format.js";
import { LABELS } from "../labels.js";

export function Loading() {
  return <p className="hint">Loading…</p>;
}

export function LoadError({ what }: { what: string }) {
  return <p role="alert">Could not load {what}. Reload the page to try again.</p>;
}

/** Shown wherever there is nothing to display yet: the three ways data gets into Supabody. */
export function GetStarted({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <section className="card empty">
      <h2>{title}</h2>
      {children}
      <p>Supabody shows what your devices and your AI assistant record. You can get data in three ways:</p>
      <ul>
        <li>
          <Link to="/settings/data-sources">Upload activity files</Link> (.fit, .gpx, .tcx, or a zip export from your watch maker).
        </li>
        <li>
          <Link to="/settings/data-sources">Connect a service</Link> such as Garmin or Intervals.icu, so new data arrives by itself.
        </li>
        <li>
          <Link to="/settings/assistant">Connect your AI assistant</Link> and tell it what to log, for example “I weighed 72.4 kg this morning”.
        </li>
      </ul>
      <p className="hint">Nothing can be typed in here by hand: changes are made through your assistant, so there is one record of who changed what.</p>
    </section>
  );
}

export function ActivityTable({ activities, units }: { activities: ActivitySummary[]; units: Units }) {
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Date</th>
            <th>Activity</th>
            <th className="num">Time</th>
            <th className="num">Distance</th>
            <th className="num wide-only">Avg heart rate</th>
            <th className="num wide-only">{LABELS.load.label}</th>
          </tr>
        </thead>
        <tbody>
          {activities.map((activity) => (
            <tr key={activity.id}>
              <td className="nowrap">{dateLabel(activity.localDate, "short")}</td>
              <td>
                <Link to="/activities/$id" params={{ id: activity.id }}>
                  {activity.name ?? sportName(activity.sport, activity.subSport)}
                </Link>
                {(activity.name || activity.shape) && (
                  <div className="hint small">{[activity.name ? sportName(activity.sport, activity.subSport) : null, activity.shape].filter(Boolean).join(" · ")}</div>
                )}
              </td>
              <td className="num">{duration(activity.movingTimeS ?? activity.elapsedTimeS)}</td>
              <td className="num">{distance(activity.distanceM, units, activity.sport)}</td>
              <td className="num wide-only">{whole(activity.avgHrBpm, "bpm")}</td>
              <td className="num wide-only">{activity.trainingStress === null ? "–" : Math.round(activity.trainingStress)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
