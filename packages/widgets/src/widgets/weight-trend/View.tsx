import { LineChart } from "../../lib/charts.js";
import { dateSpan, isNumber, isRecord, shortDate, weight, weightValue } from "../../lib/format.js";
import type { ViewProps } from "../../lib/host.js";
import type { WeightPoint, WeightTrendResult } from "../../lib/results.js";
import { common, fill } from "../../lib/strings.js";
import { Card, Details, ReloadState, Segmented, Stats, garminLine } from "../../lib/ui.js";
import { strings } from "./strings.js";

const accepts = (value: unknown): value is WeightTrendResult => isRecord(value) && typeof value.range === "string" && typeof value.from === "string" && typeof value.to === "string" && "latest" in value;

const RANGES = ["7d", "30d", "90d", "1y", "all"].map((value) => ({ value, label: strings.ranges[value]! }));

const isPoint = (value: unknown): value is WeightPoint => isRecord(value) && typeof value.date === "string" && (value.kg === null || isNumber(value.kg)) && (value.trendKg === null || isNumber(value.trendKg));

export function View({ data, prefs, reload, busy, reloadFailed }: ViewProps<WeightTrendResult>) {
  const unit = prefs.weightUnit ?? (data.preferredUnit === "lb" ? "lb" : "kg");
  // The readings come in the result when the assistant asked for them, otherwise beside it for the widget.
  const sent = Array.isArray(data.series) ? data.series : Array.isArray(prefs.extra.series) ? prefs.extra.series : [];
  const series = sent.filter(isPoint);
  const seriesBy = data.seriesBy ?? (typeof prefs.extra.seriesBy === "string" ? prefs.extra.seriesBy : "day");
  const show = (kg: number) => weight(kg, unit);
  const controls = reload ? (
    <div className="controls">
      {/* Another window is another reading of the same tool, asked for through the host. */}
      <Segmented label={strings.range} choices={RANGES} value={data.range} disabled={busy} onChange={(range) => reload("get_weight_trend", { range, to: data.to, includeSeries: true })} />
      <ReloadState busy={busy} failed={reloadFailed} />
    </div>
  ) : null;
  const subtitle = `${strings.ranges[data.range] ?? data.range} · ${dateSpan(data.from, data.to)}`;

  if (!data.latest) {
    return (
      <Card title={strings.title} attribution={garminLine(data)} subtitle={subtitle}>
        {controls}
        <p>{strings.noReadings}</p>
      </Card>
    );
  }

  const points = series.map((point) => ({
    label: shortDate(point.date),
    value: point.kg === null ? null : weightValue(point.kg, unit),
    trend: point.trendKg === null ? null : weightValue(point.trendKg, unit),
    text: `${shortDate(point.date)}: ${point.kg === null ? common.notRecorded : show(point.kg)}${point.trendKg === null ? "" : ` · ${strings.seriesTrend.toLowerCase()} ${show(point.trendKg)}`}`,
  }));
  const readingName = seriesBy === "day" ? strings.seriesReading : strings.seriesReadingAverage;

  return (
    <Card title={strings.title} attribution={garminLine(data)} subtitle={subtitle}>
      {controls}
      <p className="hero lead">
        {show(data.latest.kg)} <small>{fill(strings.on, { date: shortDate(data.latest.date) })}</small>
      </p>
      <Stats
        items={[
          ...(isNumber(data.trendKg) ? [{ label: strings.trend, value: show(data.trendKg) }] : []),
          { label: strings.weeklyRate, value: isNumber(data.weeklyRateKg) ? weight(data.weeklyRateKg, unit, true) : strings.tooFew },
          ...(data.change ? [{ label: strings.change, value: weight(data.change.kg, unit, true), note: fill(strings.since, { date: shortDate(data.change.from.date) }) }] : []),
          ...(data.target ? [{ label: strings.toTarget, value: show(data.target.remainingKg), note: `· ${fill(strings.targetLine, { n: show(data.target.targetKg) })}` }] : []),
        ]}
      />
      {points.length > 1 ? (
        <>
          <LineChart
            title={fill(strings.chartTitle, { from: shortDate(data.from), to: shortDate(data.to) })}
            summary={fill(strings.chartSummary, { n: data.daysWithReadings, latest: show(data.latest.kg), trend: isNumber(data.trendKg) ? show(data.trendKg) : common.notRecorded })}
            points={points}
            axis={(value) => value.toFixed(1)}
            series={{ value: readingName, trend: strings.seriesTrend }}
            target={data.target ? { value: weightValue(data.target.targetKg, unit), label: fill(strings.targetLine, { n: show(data.target.targetKg) }) } : null}
            tableHead={[strings.tableDate, readingName, strings.seriesTrend]}
            tableRows={series.map((point) => [shortDate(point.date), point.kg === null ? common.notRecorded : show(point.kg), point.trendKg === null ? common.notRecorded : show(point.trendKg)])}
          />
          {seriesBy === "week" ? <p className="note">{strings.byWeek}</p> : seriesBy === "month" ? <p className="note">{strings.byMonth}</p> : null}
        </>
      ) : series.length === 0 ? (
        <p className="note">{strings.noChart}</p>
      ) : null}
      <Details startOpen={prefs.expanded}>
        <Stats
          items={[
            { label: strings.readings, value: String(data.daysWithReadings) },
            ...(data.min ? [{ label: strings.lowest, value: show(data.min.kg), note: shortDate(data.min.date) }] : []),
            ...(data.max ? [{ label: strings.highest, value: show(data.max.kg), note: shortDate(data.max.date) }] : []),
            ...(data.target ? [{ label: strings.target, value: show(data.target.targetKg) }] : []),
            ...(data.target && isNumber(data.target.progressPercent) ? [{ label: strings.progress, value: `${data.target.progressPercent} %` }] : []),
            ...(data.sinceFirst ? [{ label: strings.sinceFirst, value: weight(data.sinceFirst.trendChangeKg, unit, true), note: fill(strings.since, { date: shortDate(data.sinceFirst.first.date) }) }] : []),
          ]}
        />
        <p className="note">{strings.trendNote}</p>
      </Details>
    </Card>
  );
}

export const widget = { name: "supabody-weight-trend", accepts, View };
