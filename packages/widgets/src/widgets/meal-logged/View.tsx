import { type GoalLineView, isNumber, isRecord, labelOf, longDate, orNotRecorded } from "../../lib/format.js";
import type { ViewProps } from "../../lib/host.js";
import type { MealSavedResult } from "../../lib/results.js";
import { common, fill } from "../../lib/strings.js";
import { Card, DataTable, Details, FigureList, Meters, Stats, meterRows } from "../../lib/ui.js";
import { strings } from "./strings.js";

const accepts = (value: unknown): value is MealSavedResult => isRecord(value) && isRecord(value.meal);

const MACROS = ["proteinG", "carbsG", "fatG"] as const;

export function View({ data, prefs }: ViewProps<MealSavedResult>) {
  const { meal, daySoFar } = data;
  const totals = meal.totals ?? {};
  const type = common.mealTypes[meal.mealType ?? "other"] ?? common.mealTypes.other!;
  const time = typeof meal.localTime === "string" ? meal.localTime.slice(11, 16) : "";
  const subtitle = [meal.name && meal.name !== type ? type : null, typeof meal.date === "string" ? longDate(meal.date) : null, time || null].filter(Boolean).join(" · ");
  // The day against the goals comes beside the result, for the widget only; without it the day's figures are listed plainly.
  const lines = isRecord(prefs.extra.goalProgress) ? (prefs.extra.goalProgress as Record<string, GoalLineView>) : null;
  const rows = meterRows(lines);
  const dayTotals = { ...(daySoFar?.totals ?? {}), ...(isNumber(daySoFar?.waterMl) ? { waterMl: daySoFar.waterMl } : {}) };
  const items = meal.items ?? [];
  return (
    <Card title={strings.title} subtitle={subtitle}>
      <p className="hero lead">
        {meal.name ?? type} <small>{orNotRecorded(totals.energyKcal, "kcal")}</small>
      </p>
      {data.deduplicated ? <p className="note lead">{strings.alreadySaved}</p> : null}
      <Stats items={MACROS.map((key) => ({ label: labelOf(key), value: orNotRecorded(totals[key], "g") }))} />
      {daySoFar ? (
        <>
          <h2>
            {rows.length > 0 ? strings.dayGoals : strings.daySoFar}
            {isNumber(daySoFar.meals) ? <span className="note"> · {daySoFar.meals === 1 ? strings.oneMeal : fill(strings.meals, { n: daySoFar.meals })}</span> : null}
          </h2>
          {rows.length > 0 ? <Meters rows={rows} label={strings.dayGoals} /> : <FigureList figures={dayTotals} incomplete={daySoFar.incomplete} label={strings.daySoFar} />}
        </>
      ) : null}
      <Details startOpen={prefs.expanded}>
        <h2>{strings.thisMeal}</h2>
        <FigureList figures={totals} incomplete={meal.incomplete} label={strings.mealFigures} />
        {data.notMeasured?.length ? <p className="note">{fill(strings.noFigure, { list: data.notMeasured.map((key) => labelOf(key).toLowerCase()).join(", ") })}</p> : null}
        {items.length > 0 ? (
          <DataTable
            caption={strings.items}
            head={[strings.item, strings.amount, labelOf("energyKcal"), ...MACROS.map((key) => labelOf(key))]}
            rows={items.map((item) => [
              item.name ?? "",
              isNumber(item.quantity) ? `${item.quantity} ${item.unit ?? ""}`.trim() : "",
              orNotRecorded(item.nutrients?.energyKcal, "kcal"),
              ...MACROS.map((key) => orNotRecorded(item.nutrients?.[key], "g")),
            ])}
          />
        ) : meal.totalsOnly ? (
          <p className="note">{strings.totalsOnly}</p>
        ) : null}
      </Details>
    </Card>
  );
}

export const widget = { name: "supabody-meal-logged", accepts, View };
