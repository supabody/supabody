import { type LengthUnit, type WeightUnit, cmTo, kgTo, preferredWeightUnit } from "@dynadash/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { type TrendRange, type WeightTrendView, bodyApi } from "../bodyApi.js";
import { SERIES, Stat, TrendChart } from "../charts.js";
import { api } from "../api.js";
import { type Units, dateLabel } from "../format.js";

const RANGES: Array<{ id: TrendRange; label: string }> = [
  { id: "7d", label: "Last 7 days" },
  { id: "30d", label: "Last 30 days" },
  { id: "90d", label: "Last 90 days" },
  { id: "1y", label: "Last 12 months" },
  { id: "all", label: "All time" },
];
const PER: Record<WeightTrendView["seriesBy"], string> = { day: "per day", week: "average per week", month: "average per month" };

const day = (date: string | number) => dateLabel(String(date), "short");
const one = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
/** A change with its sign spelled out, so "−0.4" is never mistaken for a weight. */
const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${one(Math.abs(value))}`;

/** The unit system to show body weight in: the profile's own weight unit when set, else its unit system. */
export function useWeightUnits(): Units {
  const profile = useQuery({ queryKey: ["profile"], queryFn: api.profile }).data;
  return profile && preferredWeightUnit(profile) === "lb" ? "imperial" : "metric";
}

/** Tape measurements for the Health page's "nothing here yet" check and the Body section. */
export function useTapeMeasurements() {
  return useQuery({ queryKey: ["body-measurements"], queryFn: bodyApi.measurements });
}

/**
 * Body weight with its smoothed trend. Read-only: weights come from a scale or
 * are logged and corrected through the assistant. Shows nothing until there is
 * a reading on record.
 */
export function WeightTrendCard() {
  const [range, setRange] = useState<TrendRange>("90d");
  const trend = useQuery({ queryKey: ["weight-trend", range], queryFn: () => bodyApi.weightTrend(range), placeholderData: (previous) => previous }).data;
  // Hidden while loading and for people who do not track weight; the picker stays once any window was shown.
  if (!trend || (trend.latest === null && range === "90d" && trend.range === "90d")) return null;
  const unit: WeightUnit = trend.preferredUnit;
  const show = (kg: number) => `${one(kgTo(kg, unit))} ${unit}`;
  const rows = trend.series.map((point) => ({ date: point.date, weight: Number(kgTo(point.kg, unit).toFixed(2)), trend: Number(kgTo(point.trendKg, unit).toFixed(2)) }));

  return (
    <section className="card" aria-label="Body weight trend">
      <h2>Body weight trend</h2>
      <div className="filters">
        <label>
          Weight period
          <select value={range} onChange={(event) => setRange(event.target.value as TrendRange)}>
            {RANGES.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {trend.latest === null ? (
        <p className="hint">No weight readings in this period.</p>
      ) : (
        <>
          <div className="stats">
            <Stat label="Latest" value={show(trend.latest.kg)} note={day(trend.latest.date)} />
            <Stat label="Trend weight" value={show(trend.trendKg!)} note="smoothed" />
            <Stat
              label="Rate"
              value={trend.weeklyRateKg === null ? "–" : `${signed(kgTo(trend.weeklyRateKg, unit))} ${unit}`}
              note={trend.weeklyRateKg === null ? "needs more readings" : "per week, last 3 weeks"}
            />
            <Stat label="Change" value={trend.change ? `${signed(kgTo(trend.change.kg, unit))} ${unit}` : "–"} note={trend.change ? `since ${day(trend.change.from.date)}` : "one reading"} />
            {trend.target && (
              <Stat
                label="Target"
                value={show(trend.target.targetKg)}
                note={trend.target.direction === "reached" ? "reached" : `${show(trend.target.remainingKg)} to ${trend.target.direction}`}
              />
            )}
          </div>
          <TrendChart
            title="Weight and trend"
            subtitle={`${unit}, ${PER[trend.seriesBy]}`}
            data={rows}
            xKey="date"
            xFormat={day}
            series={[
              { key: "weight", label: "Weight", color: SERIES[0], unit, digits: 1 },
              { key: "trend", label: "Trend", color: SERIES[1], unit, digits: 1 },
            ]}
            height={220}
          >
            <p className="hint small">
              Lowest {show(trend.min!.kg)} on {day(trend.min!.date)}, highest {show(trend.max!.kg)} on {day(trend.max!.date)}, over {trend.daysWithReadings}{" "}
              {trend.daysWithReadings === 1 ? "day" : "days"} with a reading. The trend line evens out day-to-day swings; several readings on a day count as their average.
              {trend.sinceFirst && ` Since the first reading on ${day(trend.sinceFirst.first.date)} (${show(trend.sinceFirst.first.kg)}) the trend has changed by ${signed(kgTo(trend.sinceFirst.trendChangeKg, unit))} ${unit}.`}
            </p>
          </TrendChart>
        </>
      )}
    </section>
  );
}

/** Tape measurements, as recorded. Read-only, with no targets and no assessment. */
export function BodyMeasurements() {
  const data = useTapeMeasurements().data;
  if (!data || data.sites.length === 0) return null;
  const unit: LengthUnit = data.preferredUnit;
  const show = (cm: number) => `${one(cmTo(cm, unit))} ${unit}`;
  return (
    <section className="card" aria-label="Body measurements">
      <h2>Body</h2>
      <p className="hint">
        Tape measurements from the last 12 months, as recorded. Your assistant logs and corrects them. Each site over time is on the <Link to="/body">Body page</Link>.
      </p>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Site</th>
              <th className="num">Latest</th>
              <th>Measured</th>
              <th className="num">First in period</th>
              <th className="num">Days measured</th>
            </tr>
          </thead>
          <tbody>
            {data.sites.map((site) => (
              <tr key={site.code}>
                <td>{site.label}</td>
                <td className="num">{show(site.latest.cm)}</td>
                <td>{day(site.latest.date)}</td>
                <td className="num">{site.earliest ? `${show(site.earliest.cm)} on ${day(site.earliest.date)}` : "–"}</td>
                <td className="num">{site.daysMeasured}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
