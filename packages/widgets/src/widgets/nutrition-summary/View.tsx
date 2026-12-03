import { ColumnChart } from "../../lib/charts.js";
import { type GoalLineView, amount, dateSpan, isNumber, isRecord, longDate, orNotRecorded, shortDate, weekday, withUnit } from "../../lib/format.js";
import type { ViewProps } from "../../lib/host.js";
import type { SummaryDay, SummaryResult } from "../../lib/results.js";
import { common, fill } from "../../lib/strings.js";
import { Card, DataTable, Details, FigureList, Meters, Stats, meterRows } from "../../lib/ui.js";
import { strings } from "./strings.js";

const accepts = (value: unknown): value is SummaryResult => isRecord(value) && typeof value.from === "string" && typeof value.to === "string" && Array.isArray(value.days);

const mealCount = (meals: number) => (meals === 1 ? strings.oneMeal : fill(strings.meals, { n: meals }));
const calendarDays = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

function goalLines(data: SummaryResult): Record<string, GoalLineView> | null {
  if (!isRecord(data.goalProgress)) return null;
  return Object.fromEntries(Object.entries(data.goalProgress).filter((entry): entry is [string, GoalLineView] => isRecord(entry[1])));
}

function Activity({ day }: { day: SummaryDay }) {
  if (!day.activeEnergy || !isNumber(day.activeEnergy.burnedKcal)) return null;
  return (
    <Stats
      items={[
        { label: strings.activeEnergy, value: withUnit(day.activeEnergy.burnedKcal, "kcal"), note: isNumber(day.activeEnergy.countedKcal) ? fill(strings.counted, { n: withUnit(day.activeEnergy.countedKcal, "kcal") }) : undefined },
        ...(isNumber(day.netEnergyKcal) ? [{ label: strings.net, value: withUnit(day.netEnergyKcal, "kcal") }] : []),
      ]}
    />
  );
}

function OneDay({ data, expanded }: { data: SummaryResult; expanded: boolean }) {
  const day = data.days[0];
  if (!day || ((day.meals ?? 0) === 0 && !isNumber(day.waterMl))) return <p>{strings.nothingDay}</p>;
  const totals = day.totals ?? {};
  const lines = goalLines(data);
  const rows = meterRows(lines);
  return (
    <>
      <p className="hero lead">
        {orNotRecorded(totals.energyKcal, "kcal")} <small>{mealCount(day.meals ?? 0)}</small>
      </p>
      {rows.length > 0 ? <Meters rows={rows} label={strings.goals} /> : <FigureList figures={totals} incomplete={day.incomplete} skip={["energyKcal"]} label={strings.figures} />}
      <Details startOpen={expanded}>
        {rows.length > 0 ? <FigureList figures={{ ...totals, ...(isNumber(day.waterMl) ? { waterMl: day.waterMl } : {}) }} incomplete={day.incomplete} label={strings.figures} /> : null}
        {rows.length === 0 && isNumber(day.waterMl) ? <Stats items={[{ label: strings.water, value: withUnit(day.waterMl, "ml") }]} /> : null}
        <Activity day={day} />
      </Details>
    </>
  );
}

function Range({ data, expanded }: { data: SummaryResult; expanded: boolean }) {
  const withMeals = data.days.filter((day) => (day.meals ?? 0) > 0);
  if (withMeals.length === 0) return <p>{strings.nothingRange}</p>;
  const average = data.averagePerDayWithMeals ?? {};
  const total = calendarDays(data.from, data.to);
  // One slot per calendar day; a day with nothing logged is a gap.
  const byDate = new Map(data.days.map((day) => [day.date, day]));
  const dates = Array.from({ length: Math.min(total, 62) }, (_, index) => new Date(Date.parse(`${data.to}T12:00:00Z`) - (Math.min(total, 62) - 1 - index) * 86_400_000).toISOString().slice(0, 10));
  const points = dates.map((date) => {
    const day = byDate.get(date);
    const value = day && (day.meals ?? 0) > 0 && isNumber(day.totals?.energyKcal) ? day.totals.energyKcal : null;
    return { label: dates.length <= 7 ? weekday(date) : shortDate(date), value, text: `${weekday(date)} ${shortDate(date)}: ${orNotRecorded(value, "kcal")}` };
  });
  const budget = data.goals && isNumber(data.goals.energyKcal) ? data.goals.energyKcal : null;
  const rows = meterRows(goalLines(data));
  const counted = data.averageDaysCounted ?? {};
  return (
    <>
      <Stats
        items={[
          { label: strings.averageEnergy, value: orNotRecorded(average.energyKcal, "kcal") },
          ...(["proteinG", "carbsG", "fatG"] as const).map((key) => ({ label: common.nutrients[key]!, value: orNotRecorded(average[key], "g"), note: isNumber(counted[key]) ? fill(strings.restsOn, { n: counted[key] }) : undefined })),
        ]}
      />
      <ColumnChart
        title={strings.chartTitle}
        summary={fill(strings.chartSummary, { n: withMeals.length, from: shortDate(data.from), to: shortDate(data.to), average: orNotRecorded(average.energyKcal, "kcal") })}
        points={points}
        axis={(value) => amount(value, "kcal")}
        goal={budget === null ? null : { value: budget, label: fill(strings.budgetLine, { n: amount(budget, "kcal") }) }}
        tableHead={[strings.tableDay, strings.energy]}
      />
      <Details startOpen={expanded}>
        <h2>{strings.averages}</h2>
        <FigureList figures={average} label={strings.averages} />
        {rows.length > 0 && typeof data.goalProgress?.date === "string" ? (
          <>
            <h2>{fill(strings.lastDayGoals, { date: longDate(data.goalProgress.date) })}</h2>
            <Meters rows={rows} label={strings.goals} />
          </>
        ) : null}
        <DataTable
          caption={strings.perDayTable}
          head={[strings.tableDay, strings.energy, common.nutrients.proteinG!, common.nutrients.carbsG!, common.nutrients.fatG!, strings.water]}
          rows={withMeals.map((day) => [
            shortDate(day.date),
            orNotRecorded(day.totals?.energyKcal, "kcal"),
            orNotRecorded(day.totals?.proteinG, "g"),
            orNotRecorded(day.totals?.carbsG, "g"),
            orNotRecorded(day.totals?.fatG, "g"),
            orNotRecorded(day.waterMl, "ml"),
          ])}
        />
      </Details>
    </>
  );
}

export function View({ data, prefs }: ViewProps<SummaryResult>) {
  const single = data.from === data.to;
  const total = calendarDays(data.from, data.to);
  const subtitle = single ? longDate(data.from) : `${dateSpan(data.from, data.to)} · ${fill(strings.daysWithMeals, { n: data.daysWithMeals ?? data.days.filter((day) => (day.meals ?? 0) > 0).length, total })}`;
  return (
    <Card title={strings.title} subtitle={subtitle}>
      {single ? <OneDay data={data} expanded={prefs.expanded} /> : <Range data={data} expanded={prefs.expanded} />}
    </Card>
  );
}

export const widget = { name: "supabody-nutrition-summary", accepts, View };
