import { cmTo, kgTo } from "@supabody/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { GarminAttribution } from "../components/GarminAttribution.js";
import { bodyApi } from "../bodyApi.js";
import { SERIES, Stat, TrendChart } from "../charts.js";
import { dateLabel, sourceName } from "../format.js";
import { historyApi } from "../historyApi.js";
import { BodyMeasurements, WeightTrendCard } from "./BodySection.js";
import { LoadError, Loading } from "./parts.js";

/**
 * Body: weight with its trend and target, single weight readings, each tape
 * measurement over time, and active energy with the activity-credit setting.
 * Read-only, with no targets for measurements and no assessment of any figure.
 */

const day = (date: string | number) => dateLabel(String(date), "short");
const one = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const whole = (value: number) => Math.round(value).toLocaleString();
const SHOWN_FIRST = 10;

const TAPE_PERIODS = [
  { days: 90, label: "Last 90 days" },
  { days: 365, label: "Last 12 months" },
  { days: 3660, label: "Last 10 years" },
] as const;
const ENERGY_SOURCES: Record<string, string> = { workouts: "the energy of that day's workouts" };

/** Single readings, newest first: the trend above evens them out, here they are as recorded. */
function WeightReadings() {
  const [all, setAll] = useState(false);
  const data = useQuery({ queryKey: ["body", "weights"], queryFn: () => historyApi.weights(90) }).data;
  if (!data || data.readings.length === 0) return null;
  const unit = data.preferredUnit;
  const rows = all ? data.readings : data.readings.slice(0, SHOWN_FIRST);
  return (
    <section className="card" aria-label="Weight readings">
      <h2>Weight readings</h2>
      <GarminAttribution sources={data.readings.map((reading) => reading.source)} />
      <p className="hint">
        Each reading from the last 90 days, newest first{data.truncated ? " (the newest 500)" : ""}. To add, correct or remove one, ask your assistant; readings from a scale are corrected at their source.
      </p>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Day</th>
              <th className="num">Weight</th>
              <th>Note</th>
              <th className="wide-only">From</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((reading, index) => (
              <tr key={`${reading.date} ${reading.localTime} ${index}`}>
                <td className="nowrap">
                  {day(reading.date)}
                  <div className="hint small">{reading.localTime}</div>
                </td>
                <td className="num">
                  {one(kgTo(reading.kg, unit))} {unit}
                </td>
                <td>{reading.note ?? ""}</td>
                <td className="wide-only">{sourceName(reading.source)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.readings.length > SHOWN_FIRST && (
        <p>
          <button className="link" onClick={() => setAll(!all)} aria-expanded={all}>
            {all ? `Show the newest ${SHOWN_FIRST} only` : `Show all ${data.readings.length} readings`}
          </button>
        </p>
      )}
    </section>
  );
}

/** One small chart per measured site, all on the same period, each on its own scale. */
function TapeOverTime() {
  const [days, setDays] = useState<number>(365);
  const tape = useQuery({ queryKey: ["body", "tape", days], queryFn: () => historyApi.tape(days), placeholderData: keepPreviousData }).data;
  // Hidden for people who do not use a tape measure; the picker stays once any period was shown.
  if (!tape || (tape.sites.length === 0 && days === 365)) return null;
  const unit = tape.preferredUnit;
  const show = (cm: number) => `${one(cmTo(cm, unit))} ${unit}`;
  return (
    <section className="card" aria-label="Tape measurements over time">
      <h2>Tape measurements over time</h2>
      <p className="hint">As recorded, with no targets. Each site has its own scale, so the charts show change within a site and are not to be compared with each other. Your assistant logs and corrects them.</p>
      <div className="filters">
        <label>
          Measurement period
          <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
            {TAPE_PERIODS.map((period) => (
              <option key={period.days} value={period.days}>
                {period.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {tape.sites.length === 0 ? (
        <p className="hint">No tape measurements in this period.</p>
      ) : (
        <div className="two-col">
          {tape.sites.map((site) => {
            const latest = site.entries.at(-1)!;
            const first = site.entries[0]!;
            const several = site.entries.length > 1;
            return (
              <div key={site.code} className="hist-site" role="group" aria-label={site.label}>
                <Stat label={site.label} value={show(latest.cm)} note={`on ${day(latest.date)}`} />
                {several ? (
                  <TrendChart
                    title={`${site.label} over time`}
                    subtitle={`${unit}, ${site.entries.length} days measured`}
                    data={site.entries.map((entry) => ({ date: entry.date, value: Number(cmTo(entry.cm, unit).toFixed(1)) }))}
                    xKey="date"
                    xFormat={day}
                    series={[{ key: "value", label: site.label, color: SERIES[0], unit, digits: 1 }]}
                    height={140}
                  >
                    <p className="hint small">
                      First in this period: {show(first.cm)} on {day(first.date)}.
                    </p>
                  </TrendChart>
                ) : (
                  <p className="hint small">Measured once in this period, so there is no line to draw yet.</p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** Energy burned in exercise per day, and the share that counts against intake. */
function ActiveEnergy() {
  const data = useQuery({ queryKey: ["body", "active-energy"], queryFn: () => historyApi.activeEnergy(30) }).data;
  if (!data) return null;
  const { activityCredit, days } = data;
  const custom = activityCredit.since !== null;
  if (days.length === 0 && !custom) return null;
  const partly = days.some((entry) => entry.countedKcal !== entry.burnedKcal);
  const total = days.reduce((sum, entry) => sum + entry.burnedKcal, 0);
  const sources = [...new Set(days.map((entry) => entry.source))].map((source) => ENERGY_SOURCES[source] ?? sourceName(source));
  return (
    <section className="card" aria-label="Active energy">
      <h2>Active energy</h2>
      <GarminAttribution sources={days.map((entry) => entry.source)} />
      <div className="stats">
        <Stat label="Activity credit" value={`${activityCredit.percent} %`} note={custom ? `since ${day(activityCredit.since!)}` : "the default"} />
        {days.length > 0 && <Stat label="Days with activity data" value={String(days.length)} note="of the last 30" />}
        {days.length > 0 && <Stat label="Average on those days" value={`${whole(total / days.length)} kcal`} note="burned in exercise" />}
      </div>
      <p className="hint">
        The activity credit is the share of active energy that is counted against what you ate when a day is compared with your energy goal. The goal itself stays as set. It is a setting your assistant changes for you; it cannot be changed here.
      </p>
      {days.length === 0 ? (
        <p className="hint">No activity data in the last 30 days.</p>
      ) : (
        <TrendChart
          title="Active energy per day"
          subtitle="kilocalories, last 30 days"
          data={days.map((entry) => ({ date: entry.date, burned: entry.burnedKcal, counted: entry.countedKcal }))}
          xKey="date"
          xFormat={day}
          series={[
            { key: "burned", label: "Burned", color: SERIES[0], unit: "kcal", as: "bar" },
            ...(partly ? [{ key: "counted", label: "Counted against intake", color: SERIES[1], unit: "kcal", as: "bar" as const }] : []),
          ]}
          height={200}
        >
          <p className="hint small">
            Days without activity data are left out, not shown as zero. Each day uses one source, so nothing is counted twice: {sources.join(", ")}.
          </p>
        </TrendChart>
      )}
    </section>
  );
}

/** Progress → Body: weight, tape measurements and active energy. Nothing at all when none was ever recorded. */
export function BodySections() {
  // The same queries the sections use: here they only decide between the page and the "nothing yet" notice.
  const weights = useQuery({ queryKey: ["body", "weights"], queryFn: () => historyApi.weights(90) });
  const tape = useQuery({ queryKey: ["body", "tape", 365], queryFn: () => historyApi.tape(365) });
  const energy = useQuery({ queryKey: ["body", "active-energy"], queryFn: () => historyApi.activeEnergy(30) });
  const trend = useQuery({ queryKey: ["weight-trend", "90d"], queryFn: () => bodyApi.weightTrend("90d") });

  if (weights.isPending || tape.isPending || energy.isPending || trend.isPending) return <Loading />;
  if (weights.isError || tape.isError || energy.isError || trend.isError) return <LoadError what="your body data" />;
  const nothing = trend.data.latest === null && weights.data.readings.length === 0 && tape.data.sites.length === 0 && energy.data.days.length === 0 && energy.data.activityCredit.since === null;
  if (nothing) return null;
  return (
    <section id="body" data-progress-section="Body" aria-label="Body">
      <h2>Body</h2>
      <p className="hint">Weight, tape measurements and active energy, as recorded. Nothing can be typed in here by hand: your assistant logs and corrects readings. This is information for training and everyday wellbeing, not medical advice.</p>
      <WeightTrendCard />
      <BodyMeasurements />
      <WeightReadings />
      <TapeOverTime />
      <ActiveEnergy />
    </section>
  );
}
