import { useQuery } from "@tanstack/react-query";
import { type DailyValue, type MetricTrend, api } from "../api.js";
import { BandChart } from "../charts-training.js";
import { SERIES, type Series, Stat, TrendChart } from "../charts.js";
import { type Units, dateLabel, hoursMinutes, weightUnit, weightValue } from "../format.js";
import { BodyMeasurements, WeightTrendCard, useTapeMeasurements, useWeightUnits } from "./BodySection.js";
import { GetStarted, LoadError, Loading } from "./parts.js";

const CODES = ["resting_heart_rate", "hrv_rmssd", "weight", "steps"];
const BASELINE_CODES = ["resting_heart_rate", "hrv_rmssd", "weight"];
const day = (date: string | number) => dateLabel(String(date), "short");

const STATUS_TEXT: Record<MetricTrend["status"], string> = {
  within_usual_range: "within your usual range",
  above_usual_range: "above your usual range",
  below_usual_range: "below your usual range",
  not_enough_data: "",
};

/** The same daily values with the 7-day average and the band of the user's usual range behind them. */
function BaselineTrend({ title, subtitle, trend, series, convert }: { title: string; subtitle: string; trend: MetricTrend; series: Series; convert: (value: number) => number }) {
  const text = (value: number) => `${value.toLocaleString(undefined, { maximumFractionDigits: series.digits ?? 0 })} ${series.unit}`;
  const rows = trend.series.map((row) => ({
    date: row.date,
    value: row.value === null ? null : convert(row.value),
    average: row.recentAvg === null ? null : convert(row.recentAvg),
    usual: row.usualLow === null || row.usualHigh === null ? null : ([convert(row.usualLow), convert(row.usualHigh)] as [number, number]),
  }));
  return (
    <section className="card">
      <BandChart title={title} subtitle={subtitle} rows={rows} valueLabel={series.label} format={text} dateFormat={day} height={200}>
        <p className="hint small">
          {trend.latest && `Latest: ${text(convert(trend.latest.value))} on ${day(trend.latest.date)}. `}
          {trend.status === "not_enough_data"
            ? "A usual range appears once there are enough days with a reading."
            : `Your 7-day average (${text(convert(trend.recentAvg!))}) is ${STATUS_TEXT[trend.status]} (${text(convert(trend.usualLow!))} to ${text(convert(trend.usualHigh!))}, from the 28 days before).`}{" "}
          Days without a reading are left out.
        </p>
      </BandChart>
    </section>
  );
}

function Trend({ title, subtitle, values, series, trend, convert = (value) => value }: { title: string; subtitle: string; values: DailyValue[]; series: Series; trend?: MetricTrend | undefined; convert?: (value: number) => number }) {
  if (values.length === 0) return null;
  if (trend?.series.some((row) => row.value !== null)) return <BaselineTrend title={title} subtitle={subtitle} trend={trend} series={series} convert={convert} />;
  const data = values.map((value) => ({ date: value.date, [series.key]: convert(value.value) }));
  const latest = values.at(-1)!;
  return (
    <section className="card">
      <TrendChart title={title} subtitle={subtitle} data={data} xKey="date" xFormat={day} series={[series]} height={180}>
        <p className="hint small">
          Latest: {convert(latest.value).toLocaleString(undefined, { maximumFractionDigits: series.digits ?? 0 })} {series.unit} on {day(latest.date)}. Days without a reading are left out.
        </p>
      </TrendChart>
    </section>
  );
}

export function HealthPage() {
  const units: Units = useWeightUnits();
  const metrics = useQuery({ queryKey: ["metrics", CODES], queryFn: () => api.metrics(CODES) });
  const sleep = useQuery({ queryKey: ["sleep"], queryFn: api.sleep });
  // Baselines are an extra layer: while they load, or if they fail, the plain charts are shown.
  const trends = useQuery({ queryKey: ["metric-trends", BASELINE_CODES], queryFn: () => api.metricTrends(BASELINE_CODES) }).data?.metrics;

  const tape = useTapeMeasurements();

  if (metrics.isPending || sleep.isPending) return <Loading />;
  if (metrics.isError || sleep.isError) return <LoadError what="your health data" />;
  const m = metrics.data.metrics;
  const nights = sleep.data.nights.filter((night) => !night.isNap && night.asleepS !== null);
  const nothing = CODES.every((code) => (m[code] ?? []).length === 0) && nights.length === 0 && !tape.data?.sites.length;
  if (nothing) {
    return (
      <GetStarted title="No health data yet">
        <p>Resting heart rate, heart-rate variability, weight, body measurements, steps and sleep show up here once a connected device or your assistant reports them.</p>
      </GetStarted>
    );
  }
  const lastNight = nights.at(-1);
  const average = nights.length ? nights.reduce((sum, night) => sum + night.asleepS!, 0) / nights.length : null;

  return (
    <>
      <h1>Health</h1>
      <p className="hint">
        Daily values from the last 90 days ({day(metrics.data.from)} to {day(metrics.data.to)}). This is information for training and everyday wellbeing, not medical advice.
      </p>
      <Trend title="Resting heart rate" subtitle="beats per minute, per day" values={m.resting_heart_rate ?? []} trend={trends?.resting_heart_rate} series={{ key: "v", label: "Resting heart rate", color: SERIES[0], unit: "bpm" }} />
      <Trend title="Heart-rate variability" subtitle="RMSSD in milliseconds, per day" values={m.hrv_rmssd ?? []} trend={trends?.hrv_rmssd} series={{ key: "v", label: "Heart-rate variability", color: SERIES[0], unit: "ms" }} />
      <Trend
        title="Weight"
        subtitle={`${weightUnit(units)}, last reading of each day`}
        values={m.weight ?? []}
        trend={trends?.weight}
        convert={(kg) => weightValue(kg, units)}
        series={{ key: "v", label: "Weight", color: SERIES[0], unit: weightUnit(units), digits: 1 }}
      />
      <WeightTrendCard />
      <BodyMeasurements />
      <Trend title="Steps" subtitle="total per day" values={m.steps ?? []} series={{ key: "v", label: "Steps", color: SERIES[0], unit: "steps", as: "bar" }} />
      {nights.length > 0 && (
        <section className="card">
          <div className="stats">
            <Stat label="Last night" value={hoursMinutes(lastNight!.asleepS)} note={lastNight!.score === null ? day(lastNight!.date) : `sleep score ${Math.round(lastNight!.score)}`} />
            <Stat label="Average" value={hoursMinutes(average)} note={`over ${nights.length} ${nights.length === 1 ? "night" : "nights"}`} />
          </div>
          <TrendChart
            title="Sleep"
            subtitle="hours asleep per night, last 30 days"
            data={nights.map((night) => ({ date: night.date, hours: Number((night.asleepS! / 3600).toFixed(2)) }))}
            xKey="date"
            xFormat={day}
            series={[{ key: "hours", label: "Asleep", color: SERIES[0], unit: "h", digits: 1, as: "bar" }]}
            height={180}
          />
        </section>
      )}
    </>
  );
}
