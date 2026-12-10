import type { DigestPeriod, DigestRow, NutritionDigest } from "@supabody/shared";
import { ColumnChart } from "../../lib/charts.js";
import { amount, dateSpan, isNumber, isRecord, labelOf, orNotRecorded, shortDate, statusText, weekday, weight, withUnit } from "../../lib/format.js";
import type { ViewProps } from "../../lib/host.js";
import { NUTRIENT_ORDER, common, fill } from "../../lib/strings.js";
import { Card, DataTable, Details, type MeterRow, Meters, ReloadState, Segmented, Stats, garminLine } from "../../lib/ui.js";
import { strings } from "./strings.js";

const accepts = (value: unknown): value is NutritionDigest =>
  isRecord(value) && typeof value.period === "string" && (value.mode === "day" || value.mode === "range") && typeof value.from === "string" && typeof value.to === "string" && Array.isArray(value.rows) && Array.isArray(value.highlights);

const PERIODS = (["yesterday", "today", "last_7_days", "last_30_days"] as const satisfies readonly DigestPeriod[]).map((value) => ({ value, label: strings.periods[value]! }));

/** How a row stands: for a day the tool's own status, for a range on how many days the goal was met. */
function rowStatus(row: DigestRow, range: boolean): string {
  if (!range) return statusText({ kind: row.kind ?? undefined, ...(row.status ? { status: row.status } : {}), ...(isNumber(row.remaining) ? { remaining: row.remaining } : {}), ...(isNumber(row.over) ? { over: row.over } : {}) }, row.unit);
  if (!isNumber(row.daysJudged) || !isNumber(row.daysMet)) return "";
  return isNumber(row.daysOver) && row.daysOver > 0 ? fill(strings.metOver, { n: row.daysMet, total: row.daysJudged, over: row.daysOver }) : fill(strings.metDays, { n: row.daysMet, total: row.daysJudged });
}

export function View({ data, prefs, reload, busy, reloadFailed }: ViewProps<NutritionDigest>) {
  const range = data.mode === "range";
  const unit = prefs.weightUnit ?? "kg";
  const rows = NUTRIENT_ORDER.flatMap((key) => data.rows.find((row) => row.key === key) ?? []);
  const withGoal = rows.filter((row) => isNumber(row.goal));
  const plain = rows.filter((row) => !isNumber(row.goal));
  const meters: MeterRow[] = withGoal.map((row) => ({ key: row.key, label: labelOf(row.key), actual: row.value, goal: row.goal!, unit: row.unit, kind: row.kind ?? undefined, status: rowStatus(row, range), incomplete: row.incomplete === true }));
  const energy = rows.find((row) => row.key === "energyKcal");
  const days = data.days ?? [];
  const budgets = new Set(days.flatMap((day) => (isNumber(day.energyGoal) ? [day.energyGoal] : [])));
  const budget = budgets.size === 1 ? [...budgets][0]! : null;
  const before = data.comparedWith;
  const comparedSpan = dateSpan(before.from, before.to);
  const subtitle = [
    dateSpan(data.from, data.to),
    data.asOf ? fill(strings.asOf, { time: data.asOf }) : null,
    range ? fill(strings.daysWithMeals, { n: data.daysWithMeals, total: data.calendarDays }) : null,
  ].filter(Boolean).join(" · ");

  return (
    <Card title={strings.title} attribution={garminLine(data)} subtitle={subtitle}>
      {reload ? (
        <div className="controls">
          <Segmented label={strings.period} choices={PERIODS} value={data.period} disabled={busy} onChange={(period) => reload("get_nutrition_digest", { period })} />
          <ReloadState busy={busy} failed={reloadFailed} />
        </div>
      ) : null}
      {data.daysWithMeals === 0 ? <p className="lead">{range ? strings.noMealsRange : strings.noMealsDay}</p> : null}
      {data.sparse ? <p className="note lead">{strings.sparse}</p> : null}
      {meters.length > 0 ? (
        <>
          <h2>{range ? strings.goalsRange : strings.goals}</h2>
          <Meters rows={meters} label={range ? strings.goalsRange : strings.goals} />
        </>
      ) : null}
      {range && days.some((day) => day.energyKcal !== null) ? (
        <>
          <h2>{strings.chartTitle}</h2>
          <ColumnChart
            title={strings.chartTitle}
            summary={fill(strings.chartSummary, { n: data.daysWithMeals, total: data.calendarDays, average: orNotRecorded(energy?.value, "kcal") })}
            points={days.map((day) => ({ label: days.length <= 7 ? weekday(day.date) : shortDate(day.date), value: day.energyKcal, text: `${weekday(day.date)} ${shortDate(day.date)}: ${orNotRecorded(day.energyKcal, "kcal")}` }))}
            axis={(value) => amount(value, "kcal")}
            goal={budget === null ? null : { value: budget, label: fill(strings.budgetLine, { n: amount(budget, "kcal") }) }}
            tableHead={[strings.tableDay, strings.energy]}
          />
        </>
      ) : null}
      {data.highlights.length > 0 ? (
        <>
          <h2>{strings.highlights}</h2>
          <ul className="plain">
            {data.highlights.map((highlight, index) => (
              <li key={index}>{highlight.text}</li>
            ))}
          </ul>
        </>
      ) : null}

      <Details startOpen={prefs.expanded}>
        {plain.length > 0 ? (
          <>
            <h2>{range ? strings.figuresRange : strings.figures}</h2>
            <ul className="list" aria-label={range ? strings.figuresRange : strings.figures}>
              {plain.map((row) => (
                <li key={row.key}>
                  <span>{labelOf(row.key)}</span>
                  <span className="num">{row.value === null ? common.notRecorded : `${row.incomplete ? `${common.atLeast} ` : ""}${withUnit(row.value, row.unit)}`}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {data.meals && data.meals.length > 0 ? (
          <>
            <h2>{strings.meals}</h2>
            <ul className="list">
              {data.meals.map((meal) => (
                <li key={meal.id}>
                  <span>
                    {meal.time} · {meal.name || (common.mealTypes[meal.mealType] ?? common.mealTypes.other)}
                  </span>
                  <span className="num">{orNotRecorded(meal.energyKcal, "kcal")}</span>
                </li>
              ))}
            </ul>
            {isNumber(data.mealsNotShown) && data.mealsNotShown > 0 ? <p className="note">{fill(strings.mealsNotShown, { n: data.mealsNotShown })}</p> : null}
          </>
        ) : null}
        {data.habits ? (
          <>
            <h2>{strings.habits}</h2>
            <Stats
              items={[
                { label: strings.mealsPerDay, value: String(data.habits.mealsPerDay) },
                ...data.habits.typicalTimes.map((entry) => ({ label: fill(strings.usualTime, { meal: (common.mealTypes[entry.mealType] ?? entry.mealType).toLowerCase() }), value: entry.time })),
              ]}
            />
            {data.habits.topMeals.length > 0 ? (
              <DataTable caption={strings.topMeals} head={[strings.meal, strings.times, strings.energy]} rows={data.habits.topMeals.map((meal) => [meal.name, meal.times, withUnit(meal.energyKcal, "kcal")])} />
            ) : null}
          </>
        ) : null}
        {data.activeEnergy ? (
          <>
            <h2>{strings.activeEnergy}</h2>
            <Stats
              items={[
                { label: strings.activeEnergy, value: withUnit(data.activeEnergy.burnedKcal, "kcal"), note: fill(strings.counted, { n: withUnit(data.activeEnergy.countedKcal, "kcal") }) },
                ...(isNumber(data.netEnergyKcal) ? [{ label: strings.net, value: withUnit(data.netEnergyKcal, "kcal") }] : []),
              ]}
            />
          </>
        ) : null}
        {data.weight && data.weight.latest ? (
          <>
            <h2>{strings.weight}</h2>
            <Stats
              items={[
                { label: strings.latestWeight, value: weight(data.weight.latest.kg, unit), note: fill(strings.on, { date: shortDate(data.weight.latest.date) }) },
                ...(isNumber(data.weight.weeklyRateKg) ? [{ label: strings.weeklyRate, value: weight(data.weight.weeklyRateKg, unit, true) }] : []),
                ...(isNumber(data.weight.remainingKg) ? [{ label: strings.toTarget, value: weight(data.weight.remainingKg, unit) }] : []),
              ]}
            />
          </>
        ) : null}
        {rows.length > 0 ? (
          <DataTable
            caption={before.upTo ? fill(strings.comparedUpTo, { span: comparedSpan, time: before.upTo }) : fill(strings.compared, { span: comparedSpan })}
            head={[strings.nutrient, strings.now, strings.before, strings.direction]}
            rows={rows.map((row) => [labelOf(row.key), orNotRecorded(row.value, row.unit), orNotRecorded(row.previous, row.unit), strings.trends[row.trend] ?? ""])}
          />
        ) : null}
      </Details>
    </Card>
  );
}

export const widget = { name: "supabody-nutrition-digest", accepts, View };
