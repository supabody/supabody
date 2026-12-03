import {
  INSIGHT_METRICS, type InsightMetric, type MealPattern, type MealPatterns, type MetricTrend, type NutritionTrends as Trends, type PeriodRow, TREND_GROUPINGS, TREND_WINDOWS, type TrendGrouping, type TrendWindow,
} from "@dynadash/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api.js";
import { SERIES, TrendChart } from "../charts.js";
import { dateLabel } from "../format.js";
import "../plan.css";

/**
 * The Trends part of the Nutrition page: averages over the last 7, 14 and 30 days,
 * averages per calendar period, and meal patterns. Read-only, and worded as a
 * description of the log: no advice and no verdicts.
 */

const DASH = "–";
/** Pushes the switch beside a heading to the right, as on the Calendar page. */
const HEADING = { margin: "0 auto 0 0" } as const;
const LABEL = Object.fromEntries(INSIGHT_METRICS.map((metric) => [metric.key, metric.label])) as Record<InsightMetric, string>;
const UNIT = Object.fromEntries(INSIGHT_METRICS.map((metric) => [metric.key, metric.unit])) as Record<InsightMetric, string>;
const amount = (value: number | null | undefined, unit: string) => (value === null || value === undefined ? DASH : `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`);
const daysWord = (count: number) => (count === 1 ? "1 day" : `${count} days`);
const short = (date: string) => dateLabel(date, "short");
const GOAL_WORD = { budget: "budget", target: "target", limit: "limit" } as const;
const MET_WORD = { budget: "within the budget zone", target: "reached", limit: "within the limit" } as const;
const GROUPING_NAMES: Record<TrendGrouping, string> = { week: "Weeks", month: "Months", quarter: "Quarters", year: "Years" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function periodName(row: PeriodRow, groupBy: TrendGrouping): string {
  if (groupBy === "week") return `Week of ${short(row.from)}`;
  if (groupBy === "month") return `${MONTHS[Number(row.key.slice(5, 7)) - 1]} ${row.key.slice(0, 4)}`;
  if (groupBy === "quarter") return `${row.key.slice(5)} ${row.key.slice(0, 4)}`;
  return row.key;
}

/** "reached on 4 of 6 days, over on 1", or nothing when no goal applied. */
function judged(metric: MetricTrend, days: TrendWindow): string {
  const stats = metric.windows.find((window) => window.days === days)!;
  if (metric.kind === null || !stats.daysJudged) return metric.goal === null ? "" : "no day to judge";
  return `${MET_WORD[metric.kind]} on ${stats.daysMet} of ${daysWord(stats.daysJudged)}${stats.daysOver ? `, over on ${stats.daysOver}` : ""}`;
}

function Windows({ trends }: { trends: Trends }) {
  const [days, setDays] = useState<TrendWindow>(7);
  const meta = trends.windows.find((window) => window.days === days)!;
  const rows = trends.metrics.filter((metric) => metric.goal !== null || metric.windows.some((window) => window.daysCounted > 0));
  const { logging, energyDays } = trends;
  return (
    <section className="card" aria-label="Averages over the last days">
      <div className="cal-bar">
        <h3 style={HEADING}>Averages per day</h3>
        <div className="seg" role="group" aria-label="Number of days">
          {TREND_WINDOWS.map((option) => (
            <button key={option} aria-pressed={days === option} onClick={() => setDays(option)}>
              {option} days
            </button>
          ))}
        </div>
      </div>
      <p className="hint small">
        {short(meta.from)} to {short(meta.to)}: {daysWord(meta.daysWithMeals)} with meals out of {meta.days}.{trends.todaySoFar ? " Today is still running and is not averaged yet." : ""}
      </p>
      {rows.length === 0 ? (
        <p className="hint">Nothing was logged in these days.</p>
      ) : (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Nutrient</th>
                <th className="num">Average</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((metric) => {
                const stats = metric.windows.find((window) => window.days === days)!;
                const unit = UNIT[metric.key];
                const verdict = judged(metric, days);
                return (
                  <tr key={metric.key}>
                    <td>
                      {LABEL[metric.key]}
                      {metric.kind !== null && (
                        <div className="hint small">
                          {GOAL_WORD[metric.kind]} {amount(metric.goal, unit)}
                          {verdict ? `: ${verdict}` : ""}
                          {metric.goalChanged ? " (the goal changed in these 30 days; each day is judged against its own)" : ""}
                        </div>
                      )}
                      <div className="hint small">{stats.daysCounted === 0 ? "not recorded in these days" : `${daysWord(stats.daysCounted)} counted${stats.stdDev === null ? "" : `, varies by ± ${amount(stats.stdDev, unit)}`}`}</div>
                    </td>
                    <td className="num">{stats.average === null ? "not recorded" : amount(stats.average, unit)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint small">
        A day counts for a nutrient only when it has meals and a figure for every item; other days are left out, not counted as zero. “Varies by” is the standard deviation between days.
        {trends.energyJudgedNet ? " Energy is judged after the exercise energy you chose to count is taken off." : ""}
      </p>
      <p>
        Meals logged {daysWord(logging.currentStreakDays)} in a row; the longest run in the last year is {daysWord(logging.longestStreakDays)}.
        {energyDays && ` Nearest to the energy budget: ${short(energyDays.closestToGoal.date)} (${amount(energyDays.closestToGoal.value, "kcal")}); furthest from it: ${short(energyDays.furthestFromGoal.date)} (${amount(energyDays.furthestFromGoal.value, "kcal")}).`}
      </p>
    </section>
  );
}

function Periods({ groupBy, onGroupBy, trends }: { groupBy: TrendGrouping; onGroupBy: (value: TrendGrouping) => void; trends: Trends }) {
  const periods = trends.periods;
  const rows = periods?.groupBy === groupBy ? periods.rows : [];
  const oldestFirst = [...rows].reverse();
  const budget = rows.find((row) => row.goals?.energyKcal !== undefined)?.goals?.energyKcal;
  return (
    <section className="card" aria-label="Averages by period">
      <div className="cal-bar">
        <h3 style={HEADING}>By calendar period</h3>
        <div className="seg" role="group" aria-label="Period length">
          {TREND_GROUPINGS.map((option) => (
            <button key={option} aria-pressed={groupBy === option} onClick={() => onGroupBy(option)}>
              {GROUPING_NAMES[option]}
            </button>
          ))}
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="hint">No meals have been logged yet.</p>
      ) : (
        <>
          <TrendChart
            title={`Average energy by ${groupBy}`}
            subtitle={`kilocalories per day with meals${budget ? `; latest budget ${budget.toLocaleString()} kcal` : ""}`}
            data={oldestFirst.map((row) => ({ period: periodName(row, groupBy), energy: row.average.energyKcal ?? null }))}
            xKey="period"
            series={[{ key: "energy", label: "Average energy", color: SERIES[0], unit: "kcal", as: "bar" }]}
            height={200}
          />
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Period</th>
                  <th className="num">Energy</th>
                  <th className="num">Protein</th>
                  <th className="num wide-only">Carbohydrate</th>
                  <th className="num wide-only">Fat</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const energy = row.judged.energyKcal;
                  return (
                    <tr key={row.key}>
                      <td>
                        {periodName(row, groupBy)}
                        {row.partial ? " (so far)" : ""}
                        <div className="hint small">
                          {row.daysWithMeals === 0 ? "nothing logged" : `${daysWord(row.daysWithMeals)} with meals out of ${row.calendarDays}`}
                          {energy ? `; energy within the budget zone on ${energy.met}, over on ${energy.over ?? 0}` : ""}
                          {row.daysAllMet !== null && row.daysWithMeals > 0 ? `; every goal met on ${daysWord(row.daysAllMet)}` : ""}
                          {row.daysUnderHalfEnergyGoal ? `; ${daysWord(row.daysUnderHalfEnergyGoal)} under half the budget, perhaps partly logged` : ""}
                          {row.goalsChanged ? "; goals changed in this period" : ""}
                        </div>
                      </td>
                      <td className="num">{amount(row.average.energyKcal, "kcal")}</td>
                      <td className="num">{amount(row.average.proteinG, "g")}</td>
                      <td className="num wide-only">{amount(row.average.carbsG, "g")}</td>
                      <td className="num wide-only">{amount(row.average.fatG, "g")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="hint small">Averages are per day with meals, not per calendar day. Each day is judged against the goals you had at the time. Periods before your first logged meal are not shown.</p>
        </>
      )}
    </section>
  );
}

const PATTERN_TEXT: Record<MealPattern["pattern"], { title: string; groups: [string, string] }> = {
  breakfast: { title: "Days with and without breakfast", groups: ["With breakfast", "Without breakfast"] },
  large_lunch: { title: "Days with a large lunch", groups: ["Large lunch", "Other lunch days"] },
  late_dinner: { title: "Days with a late dinner", groups: ["Late dinner", "Earlier dinner"] },
  weekend: { title: "Weekends and weekdays", groups: ["Weekend", "Weekday"] },
};

function patternNote(pattern: MealPattern): string | null {
  if (pattern.pattern === "large_lunch" && pattern.threshold?.energyKcal) return `A lunch counts as large from ${pattern.threshold.energyKcal.toLocaleString()} kcal, 1.25 times your median lunch.`;
  if (pattern.pattern === "late_dinner") return `A dinner counts as late when logged from ${pattern.threshold?.fromHour ?? 20}:00.`;
  return null;
}

function Patterns({ patterns }: { patterns: MealPatterns }) {
  const enough = patterns.daysWithMeals >= patterns.minDaysWithMeals;
  const weekdays = patterns.weekdays.filter((entry) => entry.energyKcal !== null);
  return (
    <section className="card" aria-label="Eating patterns">
      <h3>Meal patterns</h3>
      <p className="hint small">
        {short(patterns.from)} to {short(patterns.to)}: {daysWord(patterns.daysWithMeals)} with meals out of {patterns.calendarDays}. These compare groups of days in your log. A difference does not show that one thing causes the other.
      </p>
      {!enough ? (
        <p>Not enough data yet: patterns need at least {patterns.minDaysWithMeals} days with meals.</p>
      ) : (
        <>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Days compared</th>
                  <th className="num">Days</th>
                  <th className="num">Energy</th>
                  <th className="num wide-only">Protein</th>
                </tr>
              </thead>
              <tbody>
                {patterns.patterns.flatMap((pattern) => {
                  const text = PATTERN_TEXT[pattern.pattern];
                  const note = patternNote(pattern);
                  if (pattern.status !== "ok") {
                    return [
                      <tr key={pattern.pattern}>
                        <td>
                          {text.title}
                          <div className="hint small">
                            Not enough data: {pattern.groups[0].days} and {pattern.groups[1].days} days; each side needs {pattern.minDaysPerGroup}.
                          </div>
                        </td>
                        <td className="num">{DASH}</td>
                        <td className="num">{DASH}</td>
                        <td className="num wide-only">{DASH}</td>
                      </tr>,
                    ];
                  }
                  return pattern.groups.map((group, index) => (
                    <tr key={`${pattern.pattern}-${group.group}`}>
                      <td>
                        {text.groups[index]}
                        {index === 0 && note && <div className="hint small">{note}</div>}
                      </td>
                      <td className="num">{group.days}</td>
                      <td className="num">{amount(group.energyKcal, "kcal")}</td>
                      <td className="num wide-only">{amount(group.proteinG, "g")}</td>
                    </tr>
                  ));
                })}
              </tbody>
            </table>
          </div>
          {weekdays.length > 0 && (
            <TrendChart
              title="Weekday energy"
              subtitle="average kilocalories on days with meals"
              data={patterns.weekdays.map((entry) => ({ weekday: WEEKDAYS[entry.weekday - 1]!, energy: entry.energyKcal }))}
              xKey="weekday"
              series={[{ key: "energy", label: "Average energy", color: SERIES[0], unit: "kcal", as: "bar" }]}
              height={180}
            />
          )}
          {patterns.mealTypes.length > 0 && (
            <p className="hint small">
              Usual times: {patterns.mealTypes.map((entry) => `${entry.mealType.replaceAll("_", " ")} ${entry.medianTime} (${daysWord(entry.days)})`).join(", ")}.
            </p>
          )}
          {patterns.outliers.days.length > 0 && (
            <p>
              Days far from your average of {amount(patterns.outliers.meanKcal, "kcal")}: {patterns.outliers.days.map((entry) => `${short(entry.date)} (${amount(entry.value, "kcal")})`).join(", ")}.
            </p>
          )}
        </>
      )}
    </section>
  );
}

export function NutritionTrends() {
  const [groupBy, setGroupBy] = useState<TrendGrouping>("week");
  const trends = useQuery({ queryKey: ["nutrition", "trends", groupBy], queryFn: () => api.nutritionTrends(groupBy), placeholderData: keepPreviousData });
  const patterns = useQuery({ queryKey: ["nutrition", "patterns"], queryFn: () => api.nutritionPatterns() });
  // The rest of the page stands on its own: while this loads or if it fails, it simply is not there.
  if (!trends.data || !patterns.data) return trends.isError || patterns.isError ? <p className="hint">Trends could not be loaded. Reload the page to try again.</p> : null;
  return (
    <section aria-label="Trends">
      <h2>Trends</h2>
      <p className="hint">Worked out from what was logged, up to {dateLabel(trends.data.completeThrough)}. They describe your log; they are not advice.</p>
      <Windows trends={trends.data} />
      <Periods groupBy={groupBy} onGroupBy={setGroupBy} trends={trends.data} />
      <Patterns patterns={patterns.data} />
    </section>
  );
}
