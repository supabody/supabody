import { type ReactNode, useId, useState } from "react";
import { type GoalLineView, isNumber, kindWord, labelOf, statusText, unitOf, withUnit } from "./format.js";
import { NUTRIENT_ORDER, common } from "./strings.js";

/** The parts every widget is built from. */

/**
 * "Garmin [device model]" under the title when the result says it shows Garmin device data
 * (`garminData`), as Garmin's API brand guidelines ask for every view of that data.
 */
export function garminLine(data: unknown): string | null {
  if (!data || typeof data !== "object" || !("garminData" in data) || data.garminData !== true || !("garminAttribution" in data)) return null;
  const attribution = data.garminAttribution as { devices?: unknown } | null;
  const devices = Array.isArray(attribution?.devices) ? attribution.devices.filter((device): device is string => typeof device === "string") : [];
  return devices.length ? devices.join(", ") : "Garmin";
}

export function Card({ title, subtitle, attribution, children }: { title: string; subtitle?: ReactNode; attribution?: string | null; children: ReactNode }) {
  return (
    <main className="card">
      <header className="head">
        <h1>{title}</h1>
        {attribution ? <p className="sub attribution">{attribution}</p> : null}
        {subtitle ? <p className="sub">{subtitle}</p> : null}
      </header>
      {children}
      <footer className="foot">
        <p>{common.estimates}</p>
        <p>{common.settings}</p>
      </footer>
    </main>
  );
}

/** A part that starts folded unless the user asked for widgets to open with their details. */
export function Details({ startOpen, children }: { startOpen: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(startOpen);
  const id = useId();
  return (
    <section className="details">
      <button type="button" className="quiet" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {open ? common.hideDetails : common.showDetails}
      </button>
      <div id={id} hidden={!open}>
        {open ? children : null}
      </div>
    </section>
  );
}

export interface Choice<Value extends string> {
  value: Value;
  label: string;
}

/** A row of buttons of which one is chosen. */
export function Segmented<Value extends string>({ label, choices, value, onChange, disabled }: { label: string; choices: ReadonlyArray<Choice<Value>>; value: Value | null; onChange: (value: Value) => void; disabled?: boolean | undefined }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {choices.map((choice) => (
        <button key={choice.value} type="button" aria-pressed={choice.value === value} disabled={disabled} onClick={() => choice.value !== value && onChange(choice.value)}>
          {choice.label}
        </button>
      ))}
    </div>
  );
}

export interface Stat {
  label: string;
  value: string;
  note?: string | undefined;
}

export function Stats({ items }: { items: Stat[] }) {
  return (
    <dl className="stats">
      {items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>
            {item.value}
            {item.note ? <span className="note"> {item.note}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export interface MeterRow {
  key: string;
  label: string;
  /** Null = not recorded: no bar is drawn, and the row says so in words. */
  actual: number | null;
  goal: number;
  unit: string;
  kind?: string | undefined;
  status: string;
  incomplete?: boolean | undefined;
}

/**
 * One row per goal: the figure, a bar and where it stands. The bar is the figure on a
 * scale that ends at the goal or at the figure, whichever is larger; a line marks the goal.
 * One colour throughout: the bar shows an amount, not a judgement.
 */
export function Meters({ rows, label }: { rows: MeterRow[]; label: string }) {
  if (rows.length === 0) return null;
  return (
    <ul className="meters" aria-label={label}>
      {rows.map((row) => {
        const scale = Math.max(row.goal, row.actual ?? 0, Number.EPSILON);
        const figure = row.actual === null ? common.notRecorded : `${row.incomplete ? `${common.atLeast} ` : ""}${withUnit(row.actual, row.unit)}`;
        const goalText = `${kindWord(row.kind).toLowerCase()} ${withUnit(row.goal, row.unit)}`;
        return (
          <li key={row.key}>
            <div className="meter-head">
              <span className="meter-label">{row.label}</span>
              <span className="meter-figure">
                <b>{figure}</b> <span className="note">· {goalText}</span>
              </span>
            </div>
            {row.actual === null ? null : (
              <div className="meter" role="meter" aria-label={row.label} aria-valuemin={0} aria-valuemax={Number(scale.toFixed(1))} aria-valuenow={row.actual} aria-valuetext={`${figure}, ${goalText}`}>
                <div className="meter-fill" style={{ width: `${Math.min((row.actual / scale) * 100, 100)}%` }} />
                <div className="meter-goal" style={{ left: `${Math.min((row.goal / scale) * 100, 100)}%` }} />
              </div>
            )}
            {row.status ? <p className="meter-status">{row.status}</p> : null}
          </li>
        );
      })}
    </ul>
  );
}

/** Turns the tool's goal lines (keyed by nutrient) into meter rows, in the usual order. */
export function meterRows(lines: Record<string, GoalLineView> | null | undefined): MeterRow[] {
  if (!lines) return [];
  return NUTRIENT_ORDER.flatMap((key) => {
    const line = lines[key];
    if (!line || !isNumber(line.goal)) return [];
    const unit = unitOf(key);
    return [{ key, label: labelOf(key), actual: isNumber(line.actual) ? line.actual : null, goal: line.goal, unit, kind: line.kind, status: statusText(line, unit), incomplete: line.actualIsIncomplete === true }];
  });
}

export function DataTable({ caption, head, rows }: { caption: string; head: string[]; rows: Array<Array<string | number>> }) {
  return (
    <div className="table-wrap">
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            {head.map((cell, index) => (
              <th key={cell} scope="col" className={index === 0 ? "" : "num"}>
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, index) =>
                index === 0 ? (
                  <th key={index} scope="row">
                    {cell}
                  </th>
                ) : (
                  <td key={index} className="num">
                    {cell}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Shown beside controls that read a tool again. */
export function ReloadState({ busy, failed }: { busy?: boolean | undefined; failed?: boolean | undefined }) {
  if (busy) return <p className="note" role="status">{common.updating}</p>;
  if (failed) return <p className="note" role="alert">{common.reloadFailed}</p>;
  return null;
}

/** Nutrients that are listed only where a figure exists; the others say "not recorded" when one is missing. Alcohol is in a result only while the user tracks it. */
const ONLY_WHEN_PRESENT = new Set(["transFatG", "caffeineMg", "alcoholG", "waterMl"]);

/** Every nutrient of a set of totals, one per line. A missing figure is named as missing. */
export function FigureList({ figures, incomplete, skip, label }: { figures: Record<string, number | undefined>; incomplete?: readonly string[] | undefined; skip?: readonly string[]; label: string }) {
  const keys = NUTRIENT_ORDER.filter((key) => !skip?.includes(key) && (isNumber(figures[key]) || !ONLY_WHEN_PRESENT.has(key)));
  return (
    <ul className="list" aria-label={label}>
      {keys.map((key) => {
        const value = figures[key];
        return (
          <li key={key}>
            <span>{labelOf(key)}</span>
            <span className="num">{isNumber(value) ? `${incomplete?.includes(key) ? `${common.atLeast} ` : ""}${withUnit(value, unitOf(key))}` : common.notRecorded}</span>
          </li>
        );
      })}
    </ul>
  );
}
