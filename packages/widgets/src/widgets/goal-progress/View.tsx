import { isNumber, isRecord, kindWord, longDate, shortDate, weight, withUnit } from "../../lib/format.js";
import type { ViewProps } from "../../lib/host.js";
import type { GoalProgressResult } from "../../lib/results.js";
import { common, fill } from "../../lib/strings.js";
import { Card, DataTable, Details, Meters, Stats, meterRows, garminLine } from "../../lib/ui.js";
import { strings } from "./strings.js";

const accepts = (value: unknown): value is GoalProgressResult => isRecord(value) && typeof value.date === "string" && (value.progress === null || isRecord(value.progress));

export function View({ data, prefs }: ViewProps<GoalProgressResult>) {
  const rows = meterRows(data.progress);
  const unit = prefs.weightUnit ?? "kg";
  const meals = data.meals ?? 0;
  const body = data.weight;
  const groups = [
    { title: strings.budget, rows: rows.filter((row) => row.kind === "budget") },
    { title: strings.targets, rows: rows.filter((row) => row.kind === "target") },
    { title: strings.limits, rows: rows.filter((row) => row.kind === "limit") },
  ].filter((group) => group.rows.length > 0);
  return (
    <Card title={strings.title} attribution={garminLine(data)} subtitle={`${longDate(data.date)} · ${meals === 0 ? strings.nothingLogged : meals === 1 ? strings.oneMeal : fill(strings.meals, { n: meals })}`}>
      {data.progress === null ? <p>{strings.noGoals}</p> : null}
      {groups.map((group) => (
        <section key={group.title}>
          <h2>{group.title}</h2>
          <Meters rows={group.rows} label={group.title} />
        </section>
      ))}
      {data.activeEnergy && isNumber(data.activeEnergy.burnedKcal) ? (
        <>
          <h2>{strings.activeEnergy}</h2>
          <Stats
            items={[
              { label: strings.activeEnergy, value: withUnit(data.activeEnergy.burnedKcal, "kcal"), note: isNumber(data.activeEnergy.countedKcal) ? fill(strings.counted, { n: withUnit(data.activeEnergy.countedKcal, "kcal") }) : undefined },
              ...(isNumber(data.netEnergyKcal) ? [{ label: strings.net, value: withUnit(data.netEnergyKcal, "kcal") }] : []),
            ]}
          />
        </>
      ) : null}
      {body ? (
        <>
          <h2>{strings.weight}</h2>
          <Stats
            items={[
              { label: strings.latestWeight, value: isNumber(body.latestKg) ? weight(body.latestKg, unit) : strings.noWeight, note: isNumber(body.latestKg) && typeof body.measuredOn === "string" ? fill(strings.measuredOn, { date: shortDate(body.measuredOn) }) : undefined },
              ...(isNumber(body.targetKg) ? [{ label: strings.targetWeight, value: weight(body.targetKg, unit) }] : []),
              ...(isNumber(body.targetMinusLatestKg) ? [{ label: strings.toTarget, value: weight(body.targetMinusLatestKg, unit, true) }] : []),
            ]}
          />
        </>
      ) : null}
      {rows.length > 0 ? (
        <Details startOpen={prefs.expanded}>
          <DataTable
            caption={strings.table}
            head={[strings.goalColumn, strings.kindColumn, strings.setColumn, strings.dayColumn, strings.standsColumn]}
            rows={rows.map((row) => [row.label, kindWord(row.kind), withUnit(row.goal, row.unit), row.actual === null ? common.notRecorded : `${row.incomplete ? `${common.atLeast} ` : ""}${withUnit(row.actual, row.unit)}`, row.status])}
          />
          {typeof data.goalsFrom === "string" ? <p className="note">{fill(strings.goalsFrom, { date: longDate(data.goalsFrom) })}</p> : null}
        </Details>
      ) : null}
    </Card>
  );
}

export const widget = { name: "supabody-goal-progress", accepts, View };
