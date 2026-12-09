import { dateSpan, isNumber, isRecord, shortDate, weekday, withUnit } from "../../lib/format.js";
import type { ViewProps } from "../../lib/host.js";
import type { MealPlanResult, PlannedMealView } from "../../lib/results.js";
import { common, fill } from "../../lib/strings.js";
import { Card, DataTable, Details, Meters, meterRows } from "../../lib/ui.js";
import { strings } from "./strings.js";

const accepts = (value: unknown): value is MealPlanResult => isRecord(value) && Array.isArray(value.days) && value.days.every((day) => isRecord(day) && typeof day.date === "string");

const dayLabel = (date: string, today: string | undefined) => (date === today ? `${common.today}, ${shortDate(date)}` : `${weekday(date)}, ${shortDate(date)}`);
const energy = (meal: PlannedMealView) => (isNumber(meal.totals?.energyKcal) ? withUnit(meal.totals.energyKcal, "kcal") : common.notRecorded);
const stateWord = (state: PlannedMealView["state"]) => (state === "logged" ? strings.logged : state === "missed" ? strings.missed : null);

function MealLine({ meal, withDate, today }: { meal: PlannedMealView; withDate?: boolean; today?: string | undefined }) {
  const type = common.mealTypes[meal.mealType ?? "other"] ?? common.mealTypes.other!;
  const when = [withDate ? dayLabel(meal.date, today) : null, meal.localTime ?? (withDate ? null : strings.sometime)].filter(Boolean).join(", ");
  const items = (meal.items ?? []).map((item) => (isNumber(item.quantity) ? `${item.name ?? ""} (${item.quantity} ${item.unit ?? ""})`.replace(" )", ")") : (item.name ?? ""))).filter(Boolean);
  const state = stateWord(meal.state);
  return (
    <li>
      <span>
        <strong>{meal.name ?? type}</strong>
        {state ? <span className="tag">{state}</span> : null}
        <span className="note">
          {when}
          {meal.mealType && meal.mealType !== "other" ? ` · ${type}` : ""}
        </span>
        {items.length ? <span className="note">{items.join(", ")}</span> : null}
      </span>
      <span className="num">{energy(meal)}</span>
    </li>
  );
}

export function View({ data, prefs }: ViewProps<MealPlanResult>) {
  const all = [...data.days.flatMap((day) => day.meals ?? []), ...(data.missed ?? [])];
  const subtitle = data.saved ? (data.deduplicated ? strings.alreadyPlanned : strings.planned) : data.from && data.to ? dateSpan(data.from, data.to) : undefined;
  return (
    <Card title={strings.title} subtitle={subtitle}>
      {data.days.length === 0 && !data.missed?.length ? <p>{strings.nothingPlanned}</p> : null}
      {data.days.map((day) => {
        const projection = day.projection;
        const rows = meterRows(projection?.goals);
        const meals = projection?.meals ?? 0;
        const kcal = isNumber(projection?.totals?.energyKcal) ? withUnit(projection.totals.energyKcal, "kcal") : common.notRecorded;
        return (
          <section key={day.date} aria-label={dayLabel(day.date, data.today)}>
            <h2>{dayLabel(day.date, data.today)}</h2>
            <ul className="list">
              {(day.meals ?? []).map((meal, index) => (
                <MealLine key={meal.id ?? index} meal={meal} />
              ))}
            </ul>
            {projection ? (
              <>
                <h3>{strings.projection}</h3>
                <p className="note">{fill(meals === 1 ? strings.projectionOne : strings.projectionTotals, { kcal, n: meals })}</p>
                {rows.length ? <Meters rows={rows} label={strings.projection} /> : <p className="note">{strings.noGoals}</p>}
              </>
            ) : null}
          </section>
        );
      })}
      {data.missed?.length ? (
        <section aria-label={strings.missedTitle}>
          <h2>{strings.missedTitle}</h2>
          <p className="note">{strings.missedNote}</p>
          <ul className="list">
            {data.missed.map((meal, index) => (
              <MealLine key={meal.id ?? index} meal={meal} withDate today={data.today} />
            ))}
          </ul>
        </section>
      ) : null}
      {data.days.some((day) => day.projection) ? <p className="note">{strings.projectionNote}</p> : null}
      {all.length > 0 ? (
        <Details startOpen={prefs.expanded}>
          <DataTable
            caption={strings.table}
            head={[strings.dayColumn, strings.timeColumn, strings.mealColumn, strings.energyColumn, strings.stateColumn]}
            rows={all.map((meal) => [shortDate(meal.date), meal.localTime ?? strings.sometime, meal.name ?? "", energy(meal), stateWord(meal.state) ?? strings.planned_state])}
          />
        </Details>
      ) : null}
      <p className="note">{common.estimates}</p>
    </Card>
  );
}

export const widget = { name: "supabody-meal-plan", accepts, View };
