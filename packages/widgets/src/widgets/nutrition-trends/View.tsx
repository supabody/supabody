import type { InsightMetric, MetricTrend, NutritionTrends, PeriodRow, TrendGrouping, TrendWindow } from "@supabody/shared";
import { useState } from "react";
import { ColumnChart } from "../../lib/charts.js";
import { amount, isNumber, isRecord, kindWord, labelOf, longDate, orNotRecorded, shortDate, weekday, withUnit } from "../../lib/format.js";
import type { ViewProps } from "../../lib/host.js";
import { NUTRIENT_ORDER, fill } from "../../lib/strings.js";
import { Card, DataTable, Details, ReloadState, Segmented, Stats } from "../../lib/ui.js";
import { strings } from "./strings.js";

const accepts = (value: unknown): value is NutritionTrends => isRecord(value) && typeof value.to === "string" && typeof value.completeThrough === "string" && Array.isArray(value.metrics) && Array.isArray(value.windows);

const WINDOWS: ReadonlyArray<{ value: `${TrendWindow}`; label: string }> = [7, 14, 30].map((days) => ({ value: String(days) as `${TrendWindow}`, label: fill(strings.windowDays, { n: days }) }));
const GROUPINGS: ReadonlyArray<{ value: TrendGrouping; label: string }> = [
  { value: "week", label: strings.week },
  { value: "month", label: strings.month },
  { value: "quarter", label: strings.quarter },
  { value: "year", label: strings.year },
];

const MONTH = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
export function periodLabel(row: PeriodRow, groupBy: TrendGrouping): string {
  const name =
    groupBy === "week" ? fill(strings.weekOf, { date: shortDate(row.from) }) : groupBy === "month" ? MONTH.format(new Date(`${row.from}T12:00:00Z`)) : groupBy === "quarter" ? row.key.replace(/^(\d{4})-(Q\d)$/, "$2 $1") : row.key;
  return row.partial ? `${name} (${strings.soFar})` : name;
}

const metWord = (kind: MetricTrend["kind"]) => (kind === "limit" ? strings.daysMetLimit : kind === "budget" ? strings.daysMetBudget : strings.daysMetTarget);

export function View({ data, prefs, reload, busy, reloadFailed }: ViewProps<NutritionTrends>) {
  const [days, setDays] = useState<TrendWindow>(7);
  const metrics = NUTRIENT_ORDER.flatMap((key) => data.metrics.find((metric) => metric.key === key) ?? []);
  const [chosen, setChosen] = useState<InsightMetric>("energyKcal");
  const metric = metrics.find((item) => item.key === chosen) ?? metrics[0];
  const subtitle = fill(strings.through, { date: longDate(data.completeThrough) });

  if (!metric) {
    return (
      <Card title={strings.title} subtitle={subtitle}>
        <p>{strings.nothing}</p>
      </Card>
    );
  }

  const stats = metric.windows.find((window) => window.days === days);
  const window = data.windows.find((item) => item.days === days);
  const possible = metric.key === "waterMl" ? days : (window?.daysWithMeals ?? days);
  const series = data.series;
  const values = series?.values[metric.key];
  const start = series ? Math.max(series.dates.length - days, 0) : 0;
  const points = series && values ? series.dates.slice(start).map((date, index) => {
    const value = values[start + index] ?? null;
    return { label: days === 7 ? weekday(date) : shortDate(date), value, text: `${weekday(date)} ${shortDate(date)}: ${orNotRecorded(value, metric.unit)}` };
  }) : [];
  const today = data.todaySoFar;
  const todayValue = today ? today[metric.key] : undefined;
  const periods = data.periods;

  return (
    <Card title={strings.title} subtitle={subtitle}>
      <div className="controls">
        <Segmented label={strings.window} choices={WINDOWS} value={String(days) as `${TrendWindow}`} onChange={(value) => setDays(Number(value) as TrendWindow)} />
        <label className="field">
          {strings.nutrient}
          <select value={metric.key} onChange={(event) => setChosen(event.target.value as InsightMetric)}>
            {metrics.map((item) => (
              <option key={item.key} value={item.key}>
                {labelOf(item.key)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!stats || stats.daysCounted === 0 ? (
        <p className="lead">{fill(strings.noDays, { n: days })}</p>
      ) : (
        <Stats
          items={[
            { label: strings.average, value: orNotRecorded(stats.average, metric.unit), note: isNumber(metric.goal) ? `· ${kindWord(metric.kind ?? undefined).toLowerCase()} ${withUnit(metric.goal, metric.unit)}` : undefined },
            { label: strings.daysCounted, value: fill(strings.ofDays, { n: stats.daysCounted, total: Math.max(possible, stats.daysCounted) }) },
            ...(isNumber(stats.daysJudged) && isNumber(stats.daysMet) ? [{ label: metWord(metric.kind), value: fill(strings.ofDays, { n: stats.daysMet, total: stats.daysJudged }) }] : []),
            ...(isNumber(stats.daysOver) && isNumber(stats.daysJudged) ? [{ label: strings.daysOver, value: fill(strings.ofDays, { n: stats.daysOver, total: stats.daysJudged }) }] : []),
          ]}
        />
      )}
      {points.some((point) => point.value !== null) ? (
        <ColumnChart
          title={fill(strings.chartTitle, { nutrient: labelOf(metric.key), n: days })}
          summary={fill(strings.chartSummary, { counted: stats?.daysCounted ?? 0, n: days, average: orNotRecorded(stats?.average, metric.unit) })}
          points={points}
          axis={(value) => (metric.unit === "ml" && value >= 1000 ? `${amount(value / 1000, "g")} l` : amount(value, metric.unit))}
          goal={isNumber(metric.goal) && !metric.goalChanged ? { value: metric.goal, label: fill(strings.goalLine, { kind: kindWord(metric.kind ?? undefined).toLowerCase(), n: amount(metric.goal, metric.unit) }) } : null}
          tableHead={[strings.tableDay, labelOf(metric.key)]}
        />
      ) : null}
      {metric.goalChanged ? <p className="note">{strings.goalChanged}</p> : null}
      {today ? (
        <p className="note">
          {strings.todaySoFar}: {orNotRecorded(todayValue, metric.unit)} ({strings.todayNote})
        </p>
      ) : null}

      <Details startOpen={prefs.expanded}>
        <Stats
          items={[
            ...(isNumber(stats?.stdDev) ? [{ label: strings.spread, value: withUnit(stats.stdDev, metric.unit) }] : []),
            ...(metric.highest ? [{ label: strings.highest, value: withUnit(metric.highest.value, metric.unit), note: shortDate(metric.highest.date) }] : []),
            ...(metric.lowest ? [{ label: strings.lowest, value: withUnit(metric.lowest.value, metric.unit), note: shortDate(metric.lowest.date) }] : []),
            ...(isNumber(metric.metStreakDays) ? [{ label: strings.goalStreak, value: String(metric.metStreakDays) }] : []),
            { label: strings.streak, value: String(data.logging.currentStreakDays) },
            { label: strings.longestStreak, value: String(data.logging.longestStreakDays) },
          ]}
        />
        {data.energyDays && metric.key === "energyKcal" ? (
          <p className="note">
            {fill(strings.energyDays, {
              closest: `${shortDate(data.energyDays.closestToGoal.date)} (${withUnit(data.energyDays.closestToGoal.value, "kcal")})`,
              furthest: `${shortDate(data.energyDays.furthestFromGoal.date)} (${withUnit(data.energyDays.furthestFromGoal.value, "kcal")})`,
            })}
          </p>
        ) : null}
        {data.energyJudgedNet ? <p className="note">{strings.netNote}</p> : null}
        <DataTable
          caption={fill(strings.allNutrients, { n: days })}
          head={[strings.nutrientColumn, strings.average, strings.daysCounted, strings.goalColumn, strings.metColumn]}
          rows={metrics.map((item) => {
            const row = item.windows.find((entry) => entry.days === days);
            return [
              labelOf(item.key),
              orNotRecorded(row?.average, item.unit),
              row?.daysCounted ?? 0,
              isNumber(item.goal) ? withUnit(item.goal, item.unit) : "–",
              isNumber(row?.daysJudged) && isNumber(row.daysMet) ? fill(strings.ofDays, { n: row.daysMet, total: row.daysJudged }) : "–",
            ];
          })}
        />

      </Details>

      {periods || reload ? <h2>{strings.periods}</h2> : null}
      {reload ? (
        <div className="controls">
          <Segmented label={strings.periodsBy} choices={GROUPINGS} value={periods?.groupBy ?? null} disabled={busy} onChange={(groupBy) => reload("get_nutrition_trends", { to: data.to, groupBy })} />
          <ReloadState busy={busy} failed={reloadFailed} />
        </div>
      ) : null}
      {periods && periods.rows.length > 0 && !periods.metrics.includes(metric.key) ? <p className="note">{fill(strings.periodsNotFor, { list: periods.metrics.map((key) => labelOf(key).toLowerCase()).join(", ") })}</p> : null}
      {periods && periods.rows.length > 0 && periods.metrics.includes(metric.key) ? (
        <DataTable
          caption={`${strings.periods}: ${labelOf(metric.key)}`}
          head={[strings.periodColumn, strings.average, strings.mealsColumn, strings.metColumn]}
          rows={periods.rows.map((row) => {
            const judged = metric.key in row.judged ? row.judged[metric.key as keyof typeof row.judged] : undefined;
            return [
              periodLabel(row, periods.groupBy),
              orNotRecorded(row.average[metric.key], metric.unit),
              fill(strings.ofDays, { n: row.daysWithMeals, total: row.calendarDays }),
              judged ? fill(strings.ofDays, { n: judged.met, total: judged.days }) : "–",
            ];
          })}
        />
      ) : null}
    </Card>
  );
}

export const widget = { name: "supabody-nutrition-trends", accepts, View };
